import { QUOTA_FIELDS } from "./warcraftlogs-service.ts";
import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PublicKills } from "./capabilities/log-results.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import type { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import type { ReportFight, ReportMeta } from "./warcraftlogs-client.ts";
import { bestOf, bossFights, comparePulls } from "./warcraftlogs-compare.ts";
import { failureRead, finish, isRefusal, loadRaidReport, pickFight, plain, refuse, type Read, type Refusal, type WclRuntime } from "./warcraftlogs-reads.ts";
import { decodeRanking, rankedFight, type RankedFight } from "./warcraftlogs-search.ts";

const RANK_PAGES = [1, 2, 4, 8, 16, 32, 64] as const;

const CANDIDATES = 60;

const CANDIDATE_BATCH = 30;

const KILLS = 3;

const DEADLINE_MS = 90_000;

const RANK_QUERY = `query PublicKills($encounter: Int!, $difficulty: Int) { worldData { encounter(id: $encounter) { ${RANK_PAGES.map(page => `p${page}: fightRankings(page: ${page}, difficulty: $difficulty)`).join(" ")} } } ${QUOTA_FIELDS} }`;

const decodeRankPages = Schema.decodeUnknownOption(Schema.Struct({ worldData: Schema.Struct({ encounter: Schema.Record(Schema.String, Schema.Json) }) }));

const decodeReports = Schema.decodeUnknownOption(Schema.Struct({ reportData: Schema.Record(Schema.String, Schema.Json) }));

const decodeCandidate = Schema.decodeUnknownOption(Schema.Struct({
  guild: Schema.Struct({ id: Schema.Int }),
  fights: Schema.Tuple([Schema.Struct({
    encounterID: Schema.Int, difficulty: Schema.NullOr(Schema.Int), size: Schema.NullOr(Schema.Int), kill: Schema.NullOr(Schema.Boolean),
    startTime: Schema.Finite, endTime: Schema.Finite,
  })]),
}));

interface NamedFight extends RankedFight {
  readonly fightID: number;
}

function spread<T>(rows: readonly T[], count: number): T[] {
  return rows.length <= count ? [...rows] : Array.from({ length: count }, (_, index) => rows[Math.round(index * (rows.length - 1) / (count - 1))]).flatMap(row => row === undefined ? [] : [row]);
}

export function expectedKillSeconds(fight: ReportFight): number {
  const seconds = (fight.endTime - fight.startTime) / 1_000;
  const left = fight.kill === true ? 0 : fight.bossPercentage ?? 0;

  return seconds / Math.max(0.1, 1 - left / 100);
}

export function hardestBoss(meta: ReportMeta): ReportFight | null {
  const bosses = new Map<number, ReportFight[]>();

  for (const fight of bossFights(meta)) bosses.set(fight.encounterID, [...bosses.get(fight.encounterID) ?? [], fight]);
  const killed = (fights: readonly ReportFight[]): number => fights.some(fight => fight.kill === true) ? 1 : 0;
  const [hardest] = [...bosses.values()].sort((a, b) => killed(a) - killed(b) || b.length - a.length);

  return hardest === undefined ? null : bestOf(hardest)?.fight ?? null;
}

const NONE = "Warcraft Logs has no public kill of this boss at our raid size and difficulty that can be read.";

function findKills<R>(rt: WclRuntime<R>, own: string, fight: ReportFight): Effect.Effect<readonly NamedFight[] | Refusal, D1Failed | LeaseLost, R> {
  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));
  const client = rt.client;

  return Effect.gen(function*() {
    const ranked = yield* client.query(RANK_QUERY, { encounter: fight.encounterID, difficulty: fight.difficulty ?? null }, "optional");

    if (!ranked.ok) return failureRead(ranked.reason, ranked.retryAfterSeconds);
    const encounter = Option.getOrNull(decodeRankPages(ranked.value.data))?.worldData.encounter ?? {};

    const rows = RANK_PAGES.flatMap(page => Option.getOrNull(decodeRanking(encounter[`p${page}`]))?.rankings ?? []).flatMap(row => {
      const found = rankedFight(row);

      return found === null || found.fightID === null || found.code === own ? [] : [{ code: found.code, fightID: found.fightID }];
    });

    const candidates = spread([...new Map(rows.map(row => [row.code, row])).values()], CANDIDATES);

    if (candidates.length === 0) return refuse("no_baseline", NONE);

    const aliased = candidates.map((item, index) => `r${index}: report(code: "${item.code}") { guild { id } fights(fightIDs: [${item.fightID}]) { encounterID difficulty size kill startTime endTime } }`);
    const batches = Array.from({ length: Math.ceil(aliased.length / CANDIDATE_BATCH) }, (_, index) => aliased.slice(index * CANDIDATE_BATCH, (index + 1) * CANDIDATE_BATCH));
    const reads = yield* Effect.all(batches.map(batch => client.query(`query KillCandidates { reportData { ${batch.join(" ")} } ${QUOTA_FIELDS} }`, {}, "optional")), { concurrency: "unbounded" });
    const reports: Record<string, Schema.Json> = {};

    for (const read of reads) {
      if (!read.ok) return failureRead(read.reason, read.retryAfterSeconds);
      const found = Option.getOrNull(decodeReports(read.value.data))?.reportData;

      if (found === undefined) return failureRead("invalid_response", null);
      Object.assign(reports, found);
    }

    const target = expectedKillSeconds(fight);

    const near = candidates.flatMap((item, index) => {
      const report = Option.getOrNull(decodeCandidate(reports[`r${index}`]));

      if (report === null || report.guild.id === rt.guildId) return [];
      const [theirs] = report.fights;

      if (theirs.kill !== true || theirs.encounterID !== fight.encounterID || theirs.difficulty !== (fight.difficulty ?? null) || theirs.size !== (fight.size ?? null)) return [];

      return [{ item, guild: report.guild.id, off: Math.abs(Math.log((theirs.endTime - theirs.startTime) / 1_000 / target)) }];
    }).sort((a, b) => a.off - b.off);

    const kills = [...new Map(near.toReversed().map(row => [row.guild, row])).values()].sort((a, b) => a.off - b.off).slice(0, KILLS).map(row => row.item);

    return kills.length === 0 ? refuse("no_baseline", NONE) : kills;
  });
}

export function readPublicKills<R>(rt: WclRuntime<R>, raidId: number, boss: string | null, since: string): Effect.Effect<Read<PublicKills>, D1Failed | LeaseLost, LogReportStore | StrategyAccessStore | R> {
  return Effect.gen(function*() {
    const whole = yield* loadRaidReport(rt, raidId, "optional");

    if (isRefusal(whole)) return whole;
    const loaded = { ...whole, meta: { ...whole.meta, fights: (whole.meta.fights ?? []).filter(fight => whole.meta.startTime + fight.startTime >= Date.parse(since)) } };
    const wanted = boss === null ? null : plain(boss, 60).toLowerCase();
    const pull = wanted === null ? hardestBoss(loaded.meta) : bestOf(bossFights(loaded.meta).filter(fight => plain(fight.name, 60).toLowerCase().includes(wanted)))?.fight ?? null;

    if (pull === null) return refuse("no_such_fight", "Our report has no ended pull of that boss.");
    const ours = { loaded, fight: pull, pick: pull.kill === true ? "kill" as const : "best_wipe" as const };
    const notes = new Set<string>();
    const compared: PublicKills["kills"][number][] = [];
    let ourSide: PublicKills["ours"] | null = null;
    let partial = false;

    const compareAll = Effect.gen(function*() {
      const kills = yield* findKills(rt, loaded.meta.code, pull);

      if ("status" in kills) return kills;

      for (const kill of kills) {
        const other: WclRuntime<R> = { ...rt, pinned: kill.code };
        const theirs = yield* loadRaidReport(other, raidId, "optional");
        const fight = isRefusal(theirs) ? null : pickFight(theirs.meta, kill.fightID);
        const read = isRefusal(theirs) || fight === null ? null : yield* comparePulls(rt, ours, other, { loaded: theirs, fight, pick: "kill" });

        if (read === null || !("data" in read) || "unavailable" in read.data.theirs) {
          partial = true;
          notes.add("A public kill could not be read, so it is left out.");
          continue;
        }

        partial ||= read.status === "partial";
        ourSide = read.data.ours;
        compared.push({ theirs: read.data.theirs, gaps: read.data.gaps });

        for (const note of read.notes) notes.add(note);
      }

      return null;
    });

    const refused = yield* Effect.timeoutOrElse(compareAll, { duration: DEADLINE_MS, orElse: () => Effect.sync(() => {
      partial = true;
      notes.add("Warcraft Logs was slow, so not every public kill was read.");

      return null;
    }) });

    if (refused !== null) return refused;

    if (ourSide === null) return refuse("unavailable", "Warcraft Logs gave no public kill that can be read in time.");

    return finish(partial, { boss: plain(pull.name, 60), ours: ourSide, kills: compared }, [...notes]);
  });
}
