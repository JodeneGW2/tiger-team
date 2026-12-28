import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { LeaseLost } from "./capabilities/lease.ts";
import type { NightAura, NightPlayer, NightPull, NightRequest, NightReview } from "./capabilities/night-review.ts";
import type { ReviewRole } from "./capabilities/player-review.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import { reportUrl, type WclJson } from "./warcraftlogs-client.ts";
import { bossFights } from "./warcraftlogs-compare.ts";
import { coveredPct, mean, round, SHARED_DEBUFF, sum, uptimesOf, type AuraEvent } from "./warcraftlogs-player-review-math.ts";
import { SLOW_NOTE as SLOW, cacheGet, cachePut, coverageNotes, failureRead, finish, isRefusal, loadRaidReport, plain, refuse, type Read, type WclRuntime } from "./warcraftlogs-reads.ts";
import { ask, decodeEvents, lineOf, note, openSession, percentileIn, readContexts, readMaster, reportOf, roleIn, secondsInto, secondsOf, ttlOfFight, type Context, type Entry, type Master, type Pull, type Session, type Work } from "./warcraftlogs-review-reads.ts";
import { QUOTA_FIELDS } from "./warcraftlogs-service.ts";

const MAX_PULLS = 40;

const AURA_BATCH = 5;

const DEBUFF_LIMIT = 1_000;

const Maybe = Schema.NullOr(Schema.Finite);

const Aura = Schema.Struct({ buff: Maybe, debuff: Maybe });

type Aura = typeof Aura.Type;

const auraCache = { parse: Schema.decodeUnknownSync(Aura) };

const decodeBuffs = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ auras: Schema.Array(looseStruct({ name: Schema.String, totalUptime: Schema.optional(Schema.NullOr(Schema.Finite)), bands: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ startTime: Schema.Finite, endTime: Schema.Finite })))) })) }) }));

function buffPct(raw: WclJson | undefined, context: Context, name: string): number | null {
  const table = Option.getOrNull(decodeBuffs(raw));
  const rows = table?.data.auras.filter(aura => plain(aura.name, 60) === name) ?? [];

  if (table === null || rows.some(aura => (aura.totalUptime ?? 0) > 0 && !aura.bands?.length)) return null;

  return coveredPct(rows.flatMap(aura => aura.bands?.map(band => [Math.max(0, secondsInto(context, band.startTime)), secondsInto(context, band.endTime)] as const) ?? []), secondsOf(context));
}

function debuffPct(raw: WclJson | undefined, context: Context, name: string, bosses: ReadonlySet<number>): number | null {
  const page = Option.getOrNull(decodeEvents(raw));

  if (page === null || page.nextPageTimestamp != null || bosses.size === 0) return null;

  const events = page.data.flatMap((event): AuraEvent[] => event.targetID == null || !bosses.has(event.targetID) || event.type == null ? [] : [{
    name, target: `${event.targetID}:${event.targetInstance ?? 0}:${SHARED_DEBUFF.test(name) ? "" : event.sourceID ?? 0}`,
    change: Match.value(event.type).pipe(
      Match.withReturnType<AuraEvent["change"]>(),
      Match.when("applydebuff", () => "apply"),
      Match.when("removedebuff", () => "remove"),
      Match.orElse(() => "held"),
    ), at: secondsInto(context, event.timestamp),
  }]);

  return uptimesOf(events, secondsOf(context))[0]?.pct ?? 0;
}

const auraScope = (fight: number, name: string): string => `night:aura:v1:${fight}:${name.toLowerCase()}`;

function readAuras<R>(session: Session<R>, code: string, pulls: readonly Pull[], name: string, master: Master): Work<ReadonlyMap<number, Aura>, R> {
  return Effect.gen(function*() {
    const found = new Map<number, Aura>();
    const unread: Pull[] = [];
    const ids = master.spells.flatMap(spell => spell.name === name ? [spell.id] : []);
    const bosses = new Set(master.npcs.flatMap(npc => npc.boss ? [npc.id] : []));

    for (const pull of pulls) {
      const kept = yield* cacheGet(session.rt, code, auraScope(pull.fight.id, name), auraCache);

      if (kept === null) unread.push(pull);
      else found.set(pull.fight.id, kept);
    }

    for (let index = 0; index < unread.length && session.state.failure === null; index += AURA_BATCH) {
      const batch = unread.slice(index, index + AURA_BATCH);
      const fields = batch.map((_, at) => `b${at}: table(fightIDs: [$f${at}], dataType: Buffs) d${at}: events(fightIDs: [$f${at}], dataType: Debuffs, hostilityType: Enemies, startTime: $s${at}, endTime: $e${at}, filterExpression: $filter, limit: ${DEBUFF_LIMIT}) { data nextPageTimestamp }`);
      const query = `query NightAuras($code: String!, $filter: String!, ${batch.map((_, at) => `$f${at}: Int!, $s${at}: Float!, $e${at}: Float!`).join(", ")}) { reportData { report(code: $code) { ${fields.join(" ")} } } ${QUOTA_FIELDS} }`;
      const variables = Object.fromEntries(batch.flatMap(({ context, fight }, at) => [[`f${at}`, fight.id], [`s${at}`, context.fight.startTime], [`e${at}`, context.fight.endTime]]));
      const answer = yield* session.within(ask(session, query, { code, filter: `ability.id in (${ids.join(", ")})`, ...variables }), null);
      const report = reportOf(answer);

      if (report === null) continue;

      for (const [at, { context, fight }] of batch.entries()) {
        const aura: Aura = { buff: buffPct(report[`b${at}`], context, name), debuff: debuffPct(report[`d${at}`], context, name, bosses) };

        found.set(fight.id, aura);

        if (answer?.whole === true && aura.buff !== null && aura.debuff !== null) yield* cachePut(session.rt, code, auraScope(fight.id, name), aura, ttlOfFight(session.rt, context));
      }
    }

    return found;
  });
}

function auraOf<R>(session: Session<R>, code: string, pulls: readonly Pull[], asked: string): Work<NightAura, R> {
  return Effect.gen(function*() {
    const latest = pulls.reduce<Pull | undefined>((best, pull) =>
      best === undefined || pull.context.start + pull.context.fight.endTime > best.context.start + best.context.fight.endTime ? pull : best, undefined);

    const wanted = plain(asked, 60).toLowerCase();

    const master = latest === undefined || session.state.failure !== null
      ? null
      : yield* session.within(readMaster(session, code, latest.context, kept => !kept.spells.some(item => item.name.toLowerCase() === wanted)), null);

    const spell = master?.spells.find(item => item.name.toLowerCase() === wanted);
    const name = spell?.name ?? plain(asked, 60);

    if (master !== null && spell === undefined) note(session.state, `No spell with the name ${name} is in this report, so it shows 0 in each pull. Check the spelling before you say that it was never used.`, false);
    const read = master === null || spell === undefined ? new Map<number, Aura>() : yield* readAuras(session, code, pulls, name, master);
    const never = master !== null && spell === undefined;
    const auras = [...read.values()];
    const kind = auras.some(aura => (aura.buff ?? 0) > 0) ? "buff" as const : auras.some(aura => (aura.debuff ?? 0) > 0) ? "debuff" as const : null;

    const uptimeOf = (aura: Aura | undefined): number | null => {
      if (never) return 0;

      if (aura === undefined) return null;

      if (kind !== null) return aura[kind];

      return aura.buff === null || aura.debuff === null ? null : 0;
    };

    const rows = pulls.map(pull => ({ fight: pull.fight.id, uptimePct: uptimeOf(read.get(pull.fight.id)), seconds: secondsOf(pull.context) }));
    const known = rows.flatMap(row => row.uptimePct === null ? [] : [{ pct: row.uptimePct, seconds: row.seconds }]);

    if (known.length < rows.length) note(session.state, `The uptime of ${name} could not be read for ${rows.length - known.length} of ${rows.length} pulls. A null is not 0.`);

    if (kind === "debuff") note(session.state, `${name} is read as a debuff on the boss: the time any raider's ${name} was on a boss.`, false);

    if (kind === "buff") note(session.state, `${name} is read as a buff: the time that at least one raider had it, not how many had it. Say so.`, false);

    return {
      name, kind,
      pulls: rows.map(({ fight, uptimePct }) => ({ fight, uptimePct })),
      average: mean(known.map(row => row.pct)),
      weighted: known.length === 0 ? null : round(sum(known.map(row => row.pct * row.seconds)) / sum(known.map(row => row.seconds))),
      count: known.length,
    };
  });
}

function pullOf({ fight, context }: Pull): NightPull {
  const names = new Map(context.roster.map(entry => [entry.id, entry.name] as const));

  return {
    fight: fight.id, boss: plain(fight.name, 60), seconds: round(secondsOf(context)), kill: fight.kill === true,
    bossPercentLeft: fight.kill === true ? 0 : fight.bossPercentage ?? null,
    firstDeaths: context.deaths === null ? null : context.deaths.toSorted((a, b) => a.at - b.at).slice(0, 2).map(death => ({ name: death.name || (names.get(death.id) ?? "unknown"), at: round(secondsInto(context, death.at)), by: death.by })),
  };
}

interface Kill {
  readonly role: ReviewRole;
  readonly parse: number | null;
  readonly died: boolean | null;
  readonly activePct: number | null;
}

function killOf(pull: Pull, entry: Entry): Kill {
  const role = roleIn(pull.context, entry);
  const activeMs = role === "healer" ? entry.healed?.activeMs ?? null : entry.activeMs;

  return {
    role,
    parse: role === "damage" ? percentileIn(pull.context, entry.name) : null,
    died: pull.context.deaths === null ? null : pull.context.deaths.some(death => death.id === entry.id),
    activePct: lineOf(pull, entry, activeMs).activePct,
  };
}

interface Tally {
  readonly player: NightPlayer;
  readonly kills: readonly Kill[];
}

const clean = (kills: readonly Kill[]): number[] => kills.flatMap(kill => kill.parse === null || kill.died !== false ? [] : [kill.parse]);

const parsed = (kills: readonly Kill[]): number[] => kills.flatMap(kill => kill.parse === null ? [] : [kill.parse]);

function tallyOf(name: string, pulls: readonly Pull[]): Tally {
  const played = pulls.flatMap(pull => {
    const entry = pull.context.roster.find(item => item.name === name);

    return entry === undefined ? [] : [{ pull, entry }];
  });

  const kills = played.flatMap(({ pull, entry }) => pull.fight.kill === true ? [killOf(pull, entry)] : []);

  return {
    kills,
    player: {
      name,
      roles: [...new Set(played.map(({ pull, entry }) => roleIn(pull.context, entry)))],
      kills: kills.length,
      parsedKills: parsed(kills).length,
      parse: mean(parsed(kills)),
      parseWithoutDeaths: mean(clean(kills)),
      parsedKillsWithoutDeaths: clean(kills).length,
      deaths: played.some(({ pull }) => pull.context.deaths === null) ? null : sum(played.map(({ pull, entry }) => pull.context.deaths?.filter(death => death.id === entry.id).length ?? 0)),
      activePct: mean(kills.map(kill => kill.activePct)),
    },
  };
}

export function readNightReview<R>(rt: WclRuntime<R>, raidId: number, request: NightRequest): Effect.Effect<Read<NightReview>, D1Failed | LeaseLost, LogReportStore | R> {
  if (rt.client === null) return Effect.succeed(failureRead("disabled", null));

  return Effect.gen(function*() {
    const session = openSession(rt);
    const { state } = session;
    const loaded = yield* loadRaidReport(rt, raidId, "optional");

    if (isRefusal(loaded)) return loaded;
    const code = loaded.meta.code;
    const boss = request.boss === undefined ? null : plain(request.boss, 60).toLowerCase();
    const all = bossFights(loaded.meta).filter(fight => fight.inProgress !== true && (boss === null || plain(fight.name, 60).toLowerCase().includes(boss)));

    if (all.length === 0) return refuse("no_such_fight", boss === null ? "Our report has no ended boss pull." : "Our report has no ended pull of that boss.");
    const fights = all.slice(0, MAX_PULLS);
    const contexts = new Map<number, Context>();

    yield* readContexts(session, code, fights.map(fight => fight.id), contexts);

    const pulls: Pull[] = fights.flatMap(fight => {
      const context = contexts.get(fight.id);

      return context === undefined ? [] : [{ fight, context }];
    });

    if (pulls.length === 0) return state.failure ?? refuse("unavailable", [...state.notes].join(" ") || SLOW);
    const aura = request.aura === undefined ? null : yield* auraOf(session, code, pulls, request.aura);
    const tallies = [...new Set(pulls.flatMap(pull => pull.context.roster.map(entry => entry.name)))].map(name => tallyOf(name, pulls)).sort((a, b) => a.player.name.localeCompare(b.player.name));
    const kills = tallies.flatMap(tally => tally.kills);
    const unread = all.flatMap(fight => contexts.has(fight.id) ? [] : [fight.id]);

    if (unread.length > 0) note(state, `${unread.length} of ${all.length} pulls were not read (see unread), so every total and average is over the pulls that were read. Say so.`);
    note(state, "parse is the average over damage kills only, and parseWithoutDeaths leaves out the kills where that player died. activePct is over the kills the player lived through. Healers and tanks have no score by healing or damage. Deaths count every pull, wipes too.", false);

    if (pulls.some(pull => pull.context.deaths === null)) note(state, "The deaths of some pulls could not be read, so the death count of each player in them is null, and those kills are left out of the averages without deaths.");

    return finish<NightReview>(state.partial || loaded.partial, {
      raid: raidId,
      report: reportUrl(code),
      bossPulls: all.length,
      pulls: pulls.map(pullOf),
      players: tallies.map(tally => tally.player),
      damageParse: {
        all: { average: mean(parsed(kills)), count: parsed(kills).length },
        withoutDeathKills: { average: mean(clean(kills)), count: clean(kills).length },
        excluded: {
          healer: kills.filter(kill => kill.role === "healer").length,
          tank: kills.filter(kill => kill.role === "tank").length,
          noParse: kills.filter(kill => kill.role === "damage" && kill.parse === null).length,
        },
      },
      aura,
      unread,
    }, [...coverageNotes(loaded), ...state.notes]);
  });
}
