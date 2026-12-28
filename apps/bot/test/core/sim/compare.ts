import { isDeepStrictEqual } from "node:util";
import type { Scenario } from "./oracle.ts";
import { emptySlot, closedSeasonItem, opensInSeason, settlesAtDeadline, type Balance, type RaidInput, type Result, type Slot } from "./replay.ts";
import * as Match from "effect/Match";

export type Side = "bot" | "addon" | "outbox";

type Value = number | string | Slot | readonly string[] | readonly Balance[] | undefined;

export type Difference = {
  readonly side: Side;
  readonly raid: string;
  readonly field: "award" | "public" | "claims" | "exclusions" | "incidents" | "order" | "ledger" | "attendance" | "writer" | "retention";
  readonly key: string;
  readonly expected: Value;
  readonly actual: Value;
  readonly detail?: string | undefined;
  readonly onlyTurns?: boolean | undefined;
};

export type Comparison = {
  readonly differences: Difference[];
  readonly notApplicable: Map<string, number>;
};

export function count(map: Map<string, number>, key: string, total = 1): void {
  map.set(key, (map.get(key) ?? 0) + total);
}

const botWireExclusions = ["outside-claim-window", "wrong-character", "no-addon", "offline-at-click", "absent-at-kill"];

const addonWireExclusions = ["no-addon", "offline-at-click"];

const outboxWireExclusions = [...botWireExclusions, "guest", "not-enrolled"];

function exclusionVisible(side: Side, line: string): boolean {
  const reason = line.split(":").at(-1);

  return !(Match.value(side).pipe(
    Match.when("bot", () => botWireExclusions),
    Match.when("outbox", () => outboxWireExclusions),
    Match.orElse(() => addonWireExclusions),
  )).some((entry) => entry === reason);
}

export function compare(input: RaidInput, name: Side, result: Result): Comparison {
  const side = name === "addon" ? "addon" : "bot";
  const fromAddon = name !== "bot";
  const differences: Difference[] = [];
  const notApplicable = new Map<string, number>();
  const { expected, raid, season } = input;

  function match(field: Difference["field"], key: string, before: Value, after: Value, detail?: string, onlyTurns?: boolean) {
    if (!isDeepStrictEqual(before, after)) differences.push({ side: name, raid: raid.id, field, key, expected: before, actual: after, detail, onlyTurns });
  }

  function unavailable(reason: string, total = 1) {
    if (total) count(notApplicable, `${name} ${reason}`, total);
  }

  const actions = raid.batches.flatMap((batch) => batch.actions).concat(raid.actions ?? []);
  const drops = raid.batches.flatMap((batch) => batch.drops);
  const isolated = new Set<string>();

  if (fromAddon) {
    for (const drop of drops) if (!opensInSeason(input, drop) && !closedSeasonItem(input, drop)) isolated.add(drop.slotKey);
  }

  unavailable("different season from the single-season Data.lua pack", isolated.size);

  const started = new Set(input.scenario.steps.flatMap((step) => step.kind === "transition" ? [step.to] : []));

  const future = new Set(side !== "bot" ? [] : drops.filter((drop) => drop.season !== season && started.has(drop.season) &&
    !input.closedSeasons.some(({ id }) => id === drop.season)).map(({ slotKey }) => slotKey));

  unavailable("season that starts during the raid", future.size);

  if (raid === input.scenario.steps.find(({ kind }) => kind === "raid") && side === "addon") {
    unavailable("season snapshot operation: the addon reads the saved turns of Data.lua", input.scenario.steps.filter(({ kind }) => kind === "transition").length);
  }

  unavailable("bank and disenchant actions", actions.filter(({ kind }) => kind === "dispose").length);

  if (name === "outbox" && raid.scheduled === null) {
    unavailable("award of an optional run");

    return { differences, notApplicable };
  }

  const turnChecked = fromAddon && actions.some((action) => action.kind === "given" && action.checkpointTurn !== undefined);

  const logSkipped = new Set<string>([...isolated, ...future]);

  const flaggedAddon = name === "addon" && Object.values(expected.slots).some(({ incidents }) => incidents.includes("late-claim"));

  unavailable("conflict flag for a late member's claim in D1", flaggedAddon ? Object.values(expected.slots).filter(({ incidents }) => incidents.includes("late-claim")).length : 0);

  if (side === "addon") {
    unavailable("manual incident creation in Discord", actions.filter((action) => action.kind === "correction" &&
      expected.slots[action.slotKey]?.incidents.some((incident) => incident.startsWith("correction:"))).length);
    unavailable("official turn validation in D1", actions.filter((action) => action.kind === "given" && action.checkpointTurn !== undefined).length);
    unavailable("official undelivered mark in D1", actions.filter(({ kind }) => kind === "undelivered").length);
    unavailable("qualification and bench accounting in D1", Number(raid.scheduled !== null));
  } else {
    unavailable("click and proxy receipts before the lock", drops.reduce((total, drop) => total + drop.claims.length, 0));
    unavailable("failed game delivery attempt", actions.filter(({ kind }) => kind === "failed-delivery").length);
  }

  for (const key of new Set([...Object.keys(expected.slots), ...Object.keys(result.slots)])) {
    if (isolated.has(key) || future.has(key)) continue;
    const before = expected.slots[key] ?? emptySlot();
    const after = result.slots[key] ?? emptySlot();
    const checksTurn = before.incidents.includes("turn-mismatch");
    const hasUndelivered = before.status === "undelivered" && actions.some((action) => action.kind === "undelivered" && action.slotKey === key);
    const flagged = name === "addon" && before.incidents.includes("late-claim");
    const compareAward = name === "outbox" ? !checksTurn : side !== "addon" || (!checksTurn && !hasUndelivered && !flagged);
    const botPending = side === "bot" && before.status === "pending" && after.status === "pending";
    const expectedSelection = botPending ? undefined : before.selection;
    const details = after.detail;
    const comparisonStatus = (status: string) => ({ status, exclusions: [], incidents: [] });

    const withoutTurns = (selected: Slot["selection"]) => selected && {
      ...selected, changes: selected.changes.map(({ before, after }) => [before.member, before.credit, after.credit]),
    };

    const onlyTurns = before.status === after.status && expectedSelection !== undefined &&
      isDeepStrictEqual(withoutTurns(expectedSelection), withoutTurns(after.selection));

    const seasonWaiting = before.status === "unresolved" && drops.some((drop) => drop.slotKey === key && drop.season !== season);

    if (seasonWaiting && side === "bot") unavailable("season map update operation");

    if (botPending) unavailable("verified pending proposal and exact priority");

    if (!compareAward || botPending) logSkipped.add(key);

    if (compareAward) {
      match("award", key, { ...comparisonStatus(seasonWaiting && side === "bot" ? "blocked" : before.status), selection: expectedSelection },
        { ...comparisonStatus(after.status), selection: after.selection }, details, onlyTurns);
    }

    const beforeVisible = before.exclusions.filter((line) => exclusionVisible(name, line));
    const afterVisible = after.exclusions.filter((line) => exclusionVisible(name, line));
    unavailable("excluded click absent from this evidence", before.exclusions.length - beforeVisible.length);

    if (compareAward && !botPending) {
      match("exclusions", key, beforeVisible, afterVisible, details);
    }

    if (compareAward && !botPending) match("claims", key, before.claimFacts ?? [], after.claimFacts ?? [], details);

    const sharedIncidents = before.incidents.filter((incident) => side === "bot" || !incident.startsWith("correction:"));

    if (compareAward || hasUndelivered) match("incidents", key, sharedIncidents, after.incidents, details);
  }

  if (turnChecked && name === "outbox") {
    unavailable("public loot log of a turn mismatch");
  } else if (expected.publicLog !== undefined && result.publicLog !== undefined) {
    const skipped = expected.publicLog.filter(({ slot }) => logSkipped.has(slot)).map(({ line }) => line);
    const wanted = expected.publicLog.filter(({ slot }) => !logSkipped.has(slot)).map(({ line }) => line).toSorted();
    const actual = result.publicLog.filter(({ slot }) => !logSkipped.has(slot)).map(({ line }) => line).toSorted();

    for (const line of skipped) {
      const at = actual.indexOf(line);

      if (at >= 0) actual.splice(at, 1);
    }

    match("public", "public log", wanted, actual);
  } else if (expected.publicLog !== undefined) {
    unavailable("public loot log projection");
  }

  const freeRollAddon = side === "addon" && raid.scheduled === null;

  unavailable("saved order and ledgers of an optional run on the addon", Number(freeRollAddon));

  const undecided = (slot: string) => name !== "addon" && ["blocked", "unresolved"].includes(expected.slots[slot]?.status ?? "");

  unavailable("saved order position of a copy that has no award", name === "addon" ? 0 : Object.values(expected.order).flat().filter(undecided).length);

  unavailable("saved order of an optional run on the bot", Number(side !== "addon" && raid.scheduled === null));

  for (const batch of freeRollAddon || raid.scheduled === null ? [] : new Set([...Object.keys(expected.order), ...Object.keys(result.order)])) {
    const before = expected.order[batch]?.filter((slot) => !isolated.has(slot) && !undecided(slot));
    const after = fromAddon ? result.order[batch]?.filter((slot) => !isolated.has(slot)) : result.order[batch];

    if (before?.length === 0 && (after === undefined || after.length === 0)) continue;
    match("order", batch, before, after);
  }

  if (!freeRollAddon && !flaggedAddon && !turnChecked) {
    const [start] = raid.scheduled ?? raid.actual;
    const waits = side === "addon" || !settlesAtDeadline(input);
    const entering = new Set(input.scenario.members.filter(({ joinedAt }) => waits && joinedAt > start).map(({ id }) => id));

    unavailable("official enrollment at settlement in D1", entering.size);

    for (const ledger of ["ordinary", "prized", "offspec"] as const) {
      match("ledger", ledger, expected.book[ledger].filter(({ member }) => !entering.has(member)), result.book[ledger]);
    }
  }

  if (name === "bot") {
    for (const [id, book] of Object.entries(expected.closed ?? {})) {
      for (const ledger of ["ordinary", "prized", "offspec"] as const) match("ledger", `${id}:${ledger}`, book[ledger], result.closed?.[id]?.[ledger]);
    }
  }

  if (side === "bot" && raid.scheduled !== null) {
    for (const [member, seconds] of Object.entries(expected.attendance ?? {})) {
      if (!input.scenario.members.some(({ id }) => id === member)) continue;
      match("attendance", member, Math.floor(seconds / 60) * 60, result.attendance?.[member] ?? 0);
    }
  }

  if (side === "addon") match("writer", "writer", expected.writer, result.writer);

  return { differences, notApplicable };
}

export function caseId(id: string, raid: string): string {
  return `${id} / ${raid}`;
}

export async function shrink(scenario: Scenario, repeats: (input: Scenario) => Promise<boolean>): Promise<Scenario> {
  let current = scenario;
  let changed = true;

  while (changed) {
    changed = false;

    for (const candidate of smaller(current)) {
      if (!await repeats(candidate)) continue;
      current = candidate;
      changed = true;
      break;
    }
  }

  return current;
}

function* smaller(input: Scenario): Generator<Scenario> {
  for (const [raidIndex, step] of input.steps.entries()) {
    yield { ...input, steps: input.steps.filter((_, index) => index !== raidIndex) };

    if (step.kind !== "raid") continue;

    for (const [bossIndex, boss] of step.batches.entries()) {
      const replace = (replacement: typeof boss) => ({
        ...input, steps: input.steps.map((session, index) => index === raidIndex ? {
          ...step, batches: step.batches.map((other, at) => at === bossIndex ? replacement : other),
        } : session),
      });

      yield { ...input, steps: input.steps.map((session, index) => index === raidIndex
        ? { ...step, batches: step.batches.filter((_, at) => at !== bossIndex) } : session) };

      for (const [index] of boss.actions.entries()) {
        yield replace({ ...boss, actions: boss.actions.filter((_, at) => at !== index) });
      }

      if (boss.drops.length > 1) {
        for (const drop of boss.drops) {
          yield replace({ ...boss,
            drops: boss.drops.filter(({ slotKey }) => slotKey !== drop.slotKey),
            savedOrder: (boss.savedOrder ?? []).filter((slot) => slot !== drop.slotKey),
            actions: boss.actions.filter((action) => action.kind === "handoff" || action.slotKey !== drop.slotKey),
          });
        }
      }
    }

    for (const [index] of (step.actions ?? []).entries()) {
      yield { ...input, steps: input.steps.map((session, at) => raidIndex === at
        ? { ...step, actions: (step.actions ?? []).filter((_, position) => position !== index) } : session) };
    }
  }
}
