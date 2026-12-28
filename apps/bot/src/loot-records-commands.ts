import { dieOnLeaseStop } from "./lease-stop.ts";
import type { BotOperation } from "./operation-layer.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { LeaseLost } from "./capabilities/lease.ts";
import { InvalidInput, runEffect } from "./capabilities/contract.ts";
import { myLootIncidents } from "./capabilities/loot.ts";
import { changeBench, type BenchChangeInput, type OfficerBenchOperations } from "./capabilities/officer-records.ts";
import { commandReply, integerOption, stringOption, type CommandContext, type CommandInput } from "./command-context.ts";
import { benchRemovalRecount, recountBench } from "./domain/addon-settlement.ts";
import { raidWriteSelectionMessage, resolveCommandRaids, resolveRaidWrite } from "./domain/raid-commands.ts";
import { benchLine, incidentLine, listText, myLootIncidentsServices, RECORD_REFUSALS } from "./loot-records-ops.ts";
import { D1Failed } from "./stores/d1.ts";
import { LootRecordsStore, mapLootRecordsError } from "./stores/loot-records-store.ts";
import { INCIDENT_KINDS, type IncidentKind } from "./stores/incident-kinds.ts";
import { RaidStore } from "./stores/raid-store.ts";

export type LootRecordsCommandStores = BotOperation;

const withLootRecords = <A, R = never>(
  run: (store: LootRecordsStore["Service"]) => Effect.Effect<A, D1Failed, R>,
): Effect.Effect<A, D1Failed, LootRecordsStore | R> =>
  Effect.flatMap(LootRecordsStore, run).pipe(Effect.mapError(mapLootRecordsError));

export const BENCH_RECOUNTED = "The raid was already settled, so I recounted this member's raid time.";

export const BENCH_REFUSALS = {
  not_authorized: "Only an officer or the GM marks the bench.",
  missing_raid: "Couldn't find that raid.",
  invalid: "Bench minutes count from the scheduled start: from 0 or more, to more than from, and not after the end of the raid window (120 minutes at most).",
  unknown_member: "That member is not an active member.",
  not_marked: "That member is not on the bench of this raid.",
} as const;

function isKind(value: string | undefined): value is IncidentKind {
  return INCIDENT_KINDS.some(kind => kind === value);
}

function raidId(input: CommandInput, now: string): Effect.Effect<number | null | "none", D1Failed, RaidStore> {
  const selector = stringOption(input, "raid");

  if (selector === undefined) return Effect.succeed(null);

  return resolveCommandRaids(selector, now, GUILD_TIME_ZONE, input.actorId).pipe(
    Effect.map(raids => raids.length === 1 && raids[0] !== undefined ? raids[0].id : "none"),
  );
}

function recordIncident(input: CommandInput, now: string): Effect.Effect<Response, D1Failed, LootRecordsStore | RaidStore> {
  const kind = stringOption(input, "kind") ?? "other";

  if (!isKind(kind)) return Effect.succeed(commandReply(RECORD_REFUSALS.invalid));

  return Effect.gen(function* () {
    const raid = yield* raidId(input, now);

    if (raid === "none") return commandReply(RECORD_REFUSALS.missing_raid);

    const result = yield* withLootRecords(store => store.record({ member_id: input.actorId }, {
      kind,
      raidId: raid,
      itemName: stringOption(input, "item") ?? "",
      slotKey: stringOption(input, "copy") ?? null,
      summary: stringOption(input, "what") ?? "",
      fromMemberId: stringOption(input, "from") ?? null,
      toMemberId: stringOption(input, "to") ?? null,
      key: `command:${input.id}`,
      now,
    }));

    if (!("incident" in result)) return commandReply(RECORD_REFUSALS[result.outcome]);

    return commandReply(`Incident recorded. It changes nobody's credit or turn.\n${incidentLine(result.incident)}`);
  });
}

function resolveIncident(input: CommandInput, now: string): Effect.Effect<Response, D1Failed, LootRecordsStore> {
  const id = integerOption(input, "id");

  if (id === undefined) return Effect.succeed(commandReply("Give the incident number."));

  return withLootRecords(store => store.resolve({ member_id: input.actorId }, { id, resolution: stringOption(input, "resolution") ?? "", now })).pipe(
    Effect.map(result => Match.value(result).pipe(
      Match.when({ outcome: "not_authorized" }, () => commandReply(RECORD_REFUSALS.not_authorized)),
      Match.when({ outcome: "invalid" }, () => commandReply("Give the resolution in 1 to 500 letters.")),
      Match.when({ outcome: "not_found" }, () => commandReply(`There is no incident #${id}.`)),
      Match.when({ outcome: "already_resolved" }, current => commandReply(`Incident #${id} has a resolution already. It does not change.\n${incidentLine(current.incident)}`)),
      Match.when({ outcome: "resolved" }, current => commandReply(`Resolution saved. It changes nobody's credit or turn.\n${incidentLine(current.incident)}`)),
      Match.exhaustive,
    )),
  );
}

function listIncidents(input: CommandInput): Effect.Effect<Response, D1Failed, LootRecordsStore> {
  const open = stringOption(input, "show") !== "all";

  return withLootRecords(store => store.list({ member_id: input.actorId }, { open, raidId: null, limit: 25 })).pipe(
    Effect.map(incidents => incidents === null
      ? commandReply(RECORD_REFUSALS.not_authorized)
      : commandReply(listText(open ? "**Open loot incidents**" : "**Loot incidents**", incidents.map(incidentLine), open ? "No open loot incidents." : "No loot incidents."))),
  );
}

export function officerBenchOperations(context: { readonly actorId: string; readonly now: string }): OfficerBenchOperations {
  const actor = { member_id: context.actorId };

  return {
    markBench: input => withLootRecords(store => store.markBench(actor, { ...input, now: context.now })),
    recount: (raid, memberId) => recountBench(raid, memberId, context.now),
    removeAndRecount: input => withLootRecords(store =>
      store.removeBenchWithRecount(actor, input, () => benchRemovalRecount(input.raidId, input.memberId, context.now)),
    ),
  };
}

function markBench(input: CommandInput, now: string): Effect.Effect<Response, D1Failed, LootRecordsCommandStores> {
  const member = stringOption(input, "member");

  if (member === undefined) return Effect.succeed(commandReply("Pick a raid and a member."));

  return Effect.gen(function* () {
    const selected = yield* resolveRaidWrite(stringOption(input, "raid"), now, input.actorId);

    if (selected.kind !== "selected") return commandReply(raidWriteSelectionMessage(selected));

    const change: BenchChangeInput = input.values.get("remove") === true
      ? { action: "remove", raidId: selected.raid.id, memberId: member }
      : { action: "mark", raidId: selected.raid.id, memberId: member, fromMinute: integerOption(input, "from") ?? null, toMinute: integerOption(input, "to") ?? null };

    const ops = officerBenchOperations({ actorId: input.actorId, now });
    const result = yield* dieOnLeaseStop(changeBench(ops, change));

    if (!("mark" in result)) return commandReply(BENCH_REFUSALS[result.outcome]);
    const recounted = result.recounted ? `\n${BENCH_RECOUNTED}` : "";

    return commandReply((result.outcome === "removed" ? `Taken off the bench: ${result.mark.name}.` : `Bench saved. 60 minutes in the raid or on the bench credit the raid; a minute that is both counts once.\n${benchLine(result.mark)}`) + recounted);
  });
}

function myIncidents(input: CommandInput): Effect.Effect<Response, never, BotOperation> {
  return Effect.gen(function* () {
    const services = myLootIncidentsServices(input.actorId);
    const exit = yield* Effect.exit(dieOnLeaseStop(runEffect(myLootIncidents, {}, services)));

    if (Exit.isSuccess(exit)) {
      return commandReply(listText("**Loot incidents about you**", exit.value.incidents.map(incident => incident.line), "No loot incidents are about you."));
    }

    const failure = Cause.findErrorOption(exit.cause);

    if (Option.isSome(failure)) {
      if (failure.value instanceof InvalidInput || failure.value instanceof D1Failed) return commandReply("The bot didn't get an answer. Try again in a minute.");

      return commandReply("This command is for active members.");
    }

    const squashed = Cause.squash(exit.cause);

    if (squashed instanceof LeaseLost) return yield* Effect.die(squashed);

    return commandReply("The bot didn't get an answer. Try again in a minute.");
  });
}

const isSettledExit = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Exit<A, E> =>
  Exit.isExit(program);

export function handleLootRecordsCommand(
  input: CommandInput,
  ctx: Pick<CommandContext, "now">,
): Effect.Effect<Response | null, never, LootRecordsCommandStores> {
  if (input.name !== "records") return Effect.succeed(null);

  if (input.path[1] === "mine") return myIncidents(input);

  const selected = Match.value(input.path[1]).pipe(
    Match.when("incident", () => recordIncident(input, ctx.now)),
    Match.when("resolve", () => resolveIncident(input, ctx.now)),
    Match.when("incidents", () => listIncidents(input)),
    Match.when("bench", () => markBench(input, ctx.now)),
    Match.orElse(() => Effect.succeed<Response | null>(null)),
  );

  if (isSettledExit(selected)) {
    return Exit.isSuccess(selected)
      ? Exit.succeed(selected.value)
      : Effect.succeed<Response | null>(commandReply("The bot didn't get an answer. Try again in a minute."));
  }

  return selected.pipe(
    Effect.catch(() => Effect.succeed<Response | null>(commandReply("The bot didn't get an answer. Try again in a minute."))),
    Effect.catchDefect(() => Effect.succeed<Response | null>(commandReply("The bot didn't get an answer. Try again in a minute."))),
  );
}
