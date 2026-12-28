import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import type { ComparedPull, PullBaselineKind, PullComparison, PullDeltas, PullDetail, PullSummary } from "./capabilities/live-pull-results.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import { readTargetDamage } from "./warcraftlogs-compare.ts";
import { isTarget, loadAbilities, loadTarget, readCooldowns, readDeaths, type Target } from "./warcraftlogs-live.ts";
import { bestEarlierPull, betterPull, fightLine, finish, refuse, sameEncounter, type Read, type WclRuntime } from "./warcraftlogs-reads.ts";

interface BaselinePull extends Target {
  readonly kinds: readonly PullBaselineKind[];
  readonly date?: string | undefined;
}

const TOP_TAKEN = 3;

const delta = (current: number | null, baseline: number | null): number | null => current === null || baseline === null ? null : Math.round((current - baseline) * 10) / 10;

function position({ loaded, fight }: Target): PullSummary {
  const line = fightLine(loaded.meta, fight);
  const pull = (loaded.meta.fights ?? []).filter(other => sameEncounter(other, fight) && (other.startTime < fight.startTime || (other.startTime === fight.startTime && other.id <= fight.id))).length;

  return { pull, fight: fight.id, result: line.result, left: line.result === "kill" ? 0 : line.wipePercent, seconds: line.durationSeconds };
}

function pullStats<R>(rt: WclRuntime<R>, target: Target) {
  return Effect.gen(function*() {
    const { loaded, fight } = target;

    const [deaths, taken, targets, cooldowns] = yield* Effect.all([
      readDeaths(rt, target, "optional"),
      loadAbilities(rt, loaded.meta, fight, "optional"),
      readTargetDamage(rt, loaded.meta, fight),
      readCooldowns(rt, target),
    ], { concurrency: "unbounded" });

    const info = position(target);
    const damage = targets.ok ? targets.value : null;
    const deathCount = "data" in deaths ? deaths.data.count : null;
    const timedDeaths = "data" in deaths ? deaths.data.deaths.flatMap(row => row.atSeconds === null ? [] : [{ who: row.name, by: row.killedBy, id: row.killedById, at: row.atSeconds }]) : null;
    const first = "data" in deaths && deathCount !== null && timedDeaths !== null && timedDeaths.length === deaths.data.deaths.length ? timedDeaths.slice(0, 2) : null;
    const heals = "data" in cooldowns ? cooldowns.data.uses.flatMap(use => use.kind === "heal" ? [{ spell: use.spell, who: use.who, t: use.t }] : []) : null;
    const healsComplete = cooldowns.status === "ok" && cooldowns.data.truncated !== true;
    const abilities = taken.ok && !taken.partial ? taken.value : null;
    const notes: string[] = [];

    if (deathCount === null || first === null || first.some(row => row.by === null)) notes.push("death details");

    if (abilities === null) notes.push("damage taken");

    if (damage === null || damage.unnamed) notes.push("damage by target");

    if (!healsComplete) notes.push("healing cooldowns");

    const view: PullDetail = { ...info, deaths: deathCount, first, bossDps: damage?.damage.bossPerSecond ?? null, addsDps: damage?.unnamed === false ? damage.damage.addsPerSecond : null, heals };

    return { seconds: Math.max(1, (fight.endTime - fight.startTime) / 1_000), view, abilities, healsComplete, notes };
  });
}

type Stats = Effect.Success<ReturnType<typeof pullStats>>;

type Ability = NonNullable<Stats["abilities"]>["rows"][number];

function abilityDeltas(current: Stats, baseline: Stats) {
  if (current.abilities === null || baseline.abilities === null) return null;
  const key = (row: Ability) => row.id ?? row.ability;
  const now = new Map(current.abilities.rows.map(row => [key(row), row]));
  const before = new Map(baseline.abilities.rows.map(row => [key(row), row]));
  const top = new Map([...current.abilities.rows.slice(0, TOP_TAKEN), ...baseline.abilities.rows.slice(0, TOP_TAKEN)].map(row => [key(row), row]));
  const gone = baseline.abilities.cut ? null : 0;
  const added = current.abilities.cut ? null : 0;

  return [...top.entries()].map(([id, row]) => {
    const damage = now.get(id)?.damage ?? added;
    const prior = before.get(id)?.damage ?? gone;

    const rate = damage === null ? null : damage / current.seconds;
    const priorRate = prior === null ? null : prior / baseline.seconds;

    return { ability: row.ability, id: row.id, takenPerSecond: rate === null ? null : Math.round(rate * 10) / 10, delta: delta(rate, priorRate) };
  });
}

function healingDeltas(current: Stats, baseline: Stats) {
  const nowUses = current.view.heals;
  const beforeUses = baseline.view.heals;

  if (!current.healsComplete || !baseline.healsComplete || nowUses === null || beforeUses === null) return null;
  const spells = new Set([...nowUses, ...beforeUses].map(use => use.spell));

  return [...spells].map(spell => {
    const now = nowUses.filter(use => use.spell === spell);
    const before = beforeUses.filter(use => use.spell === spell);
    const timed = now.every(use => use.t !== null) && before.every(use => use.t !== null);

    return { spell, count: timed ? now.length - before.length : null, seconds: delta(now[0]?.t ?? null, before[0]?.t ?? null) };
  });
}

function differences(current: Stats, baseline: Stats): PullDeltas {
  const now = current.view;
  const before = baseline.view;

  return {
    left: delta(now.left, before.left), seconds: delta(now.seconds, before.seconds), deaths: delta(now.deaths, before.deaths),
    firstAt: delta(now.first?.[0]?.at ?? null, before.first?.[0]?.at ?? null), bossDps: delta(now.bossDps, before.bossDps), addsDps: delta(now.addsDps, before.addsDps),
    taken: abilityDeltas(current, baseline), heals: healingDeltas(current, baseline),
  };
}

export function readPullComparison<R>(rt: WclRuntime<R>, raidId: number, fightId: number): Effect.Effect<Read<PullComparison>, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function*() {
    const target = yield* loadTarget(rt, raidId, fightId);

    if (!isTarget(target)) return target;
    const { loaded, fight } = target;

    if (fight.inProgress === true) return refuse("not_ready", "This pull is still in progress.");
    const prior = (loaded.meta.fights ?? []).filter(other => sameEncounter(other, fight) && other.id !== fight.id && other.inProgress !== true && other.endTime <= fight.startTime);
    prior.sort((a, b) => a.startTime - b.startTime || a.id - b.id);
    const previous = prior.at(-1);
    const best = prior.reduce<typeof previous>((pick, other) => betterPull(other, pick) ? other : pick, undefined);
    const tonight: BaselinePull[] = [];

    if (previous !== undefined) tonight.push({ loaded, fight: previous, kinds: best?.id === previous.id ? ["previous", "bestTonight"] : ["previous"] });

    if (best !== undefined && best.id !== previous?.id) tonight.push({ loaded, fight: best, kinds: ["bestTonight"] });

    const statsOf = (pull: BaselinePull) => Effect.map(pullStats(rt, pull), stats => ({ pull, stats }));
    const hasTonight = tonight.length > 0;

    const earlierWork = Effect.gen(function*() {
      const earlier = yield* bestEarlierPull(rt, raidId, loaded.meta, fight);
      const pick = "data" in earlier ? earlier.data.pick : null;

      if (pick === null) return { earlier, compared: null, own: null };
      const baseline = statsOf({ ...pick, kinds: ["bestEarlier"] });

      if (hasTonight) return { earlier, compared: yield* baseline, own: null };
      const [compared, own] = yield* Effect.all([baseline, pullStats(rt, target)], { concurrency: "unbounded" });

      return { earlier, compared, own };
    });

    const [{ earlier, compared: earlierPull, own: earlierOwn }, current, tonightPulls] = yield* Effect.all(
      [earlierWork, hasTonight ? pullStats(rt, target) : Effect.succeed(null), Effect.all(tonight.map(statsOf), { concurrency: "unbounded" })],
      { concurrency: "unbounded" },
    );

    const compared = earlierPull === null ? tonightPulls : [...tonightPulls, earlierPull];
    const notes = "data" in earlier ? [...earlier.notes] : [earlier.message];
    const partial = loaded.partial || earlier.status !== "ok";

    if (compared.length === 0) return finish<PullComparison>(partial, { current: position(target), baselines: [] }, notes);
    const own = current ?? earlierOwn ?? (yield* pullStats(rt, target));
    const result: ComparedPull[] = [];

    if (own.notes.length > 0) notes.push(`Current pull missing ${own.notes.join(", ")}.`);

    for (const { pull, stats } of compared) {
      result.push({ ...stats.view, kinds: pull.kinds, date: pull.date, delta: differences(own, stats) });

      if (stats.notes.length > 0) notes.push(`${pull.kinds.join(" and ")} missing ${stats.notes.join(", ")}.`);
    }

    return finish<PullComparison>(partial || notes.length > 0, { current: own.view, baselines: result }, notes);
  });
}
