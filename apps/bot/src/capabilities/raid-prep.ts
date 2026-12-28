import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type { PreparationOutcome } from "../stores/preparation-store.ts";
import type { RaidCommandRecord } from "../stores/raid-store.ts";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import { defineAgentContract } from "./agent.ts";
import { implement, strictFields, type Contract, type Operation } from "./contract.ts";
import { strictParameters, trimmedRange } from "./effect-parameters.ts";
import { NO_RAID, RaidId } from "./raid-common.ts";

const NOT_RAIDER = "Raid prep is only for active raid members.";

export const RAID_PLAN_INVALID_MESSAGE = "Give an optional raid id and an optional boss name.";

export const MARK_BOSS_READY_INVALID_MESSAGE = "Give the boss name. Nothing was changed.";

export const POST_RAID_ROSTER_INVALID_MESSAGE = "Give an optional raid id.";

const BossName = trimmedRange(1, 100);

const RaidPlanInput = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
  boss: Schema.optionalKey(BossName),
});

const MarkBossReadyInput = Schema.Struct({
  boss: BossName,
  raid: Schema.optionalKey(RaidId),
});

const PostRaidRosterInput = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
});

export interface BossRef {
  readonly raid: number;
  readonly boss: string;
}

interface BossPlan {
  readonly boss: string;
  readonly thread: string | null;
}

export interface BossAssignment {
  readonly assignment: string | null;
  readonly markedReady: boolean;
}

interface OverviewAssignment extends BossAssignment {
  readonly boss: string;
  readonly assignment: string;
}

interface RaidPlanOverview {
  readonly brief: { readonly url: string; readonly sources: readonly string[] } | null;
  readonly assignments: readonly OverviewAssignment[];
  readonly bosses: readonly string[];
}

interface ConfirmedRoster {
  readonly lines: string;
  readonly publishCard: () => Operation<string>;
}

export interface PrepJobs {
  readonly canPrepare: () => Operation<boolean>;
  readonly findBoss: (boss: string, raid: number | undefined) => Operation<BossRef | null>;
  readonly bossPlan: (found: BossRef) => Operation<BossPlan | null>;
  readonly assignment: (found: BossRef) => Operation<BossAssignment | null>;
  readonly raid: (id: number | undefined) => Operation<RaidCommandRecord | null>;
  readonly label: (raid: RaidCommandRecord) => string;
  readonly overview: (raid: number) => Operation<RaidPlanOverview>;
  readonly markReady: (found: BossRef) => Operation<PreparationOutcome>;
  readonly isHeld: (raid: number) => Operation<boolean>;
  readonly canReadRoster: (raid: RaidCommandRecord) => Operation<boolean>;
  readonly confirmedRoster: (raid: RaidCommandRecord) => Operation<ConfirmedRoster | null>;
  readonly isOfficer: () => Operation<boolean>;
}

export class RaidPrep extends Context.Service<RaidPrep, PrepJobs>()("tiger/capabilities/RaidPrep") {}

const RaidPrepRefusal = Schema.Struct({ error: Schema.String });

const RaidPlanOutput = Schema.Union([
  Schema.Struct({ plan: Schema.Null, message: Schema.String }),
  Schema.Struct({ raid: Schema.Finite, boss: Schema.String, thread: Schema.String, yourAssignment: Schema.NullOr(Schema.String), markedReady: Schema.Boolean }),
  Schema.Struct({
    raid: Schema.Finite, label: Schema.String, starts_at: Schema.String,
    brief: Schema.NullOr(Schema.Struct({ url: Schema.String, sources: Schema.Array(Schema.String) })),
    bossesWithPlans: Schema.Array(Schema.String),
    yourAssignments: Schema.Array(Schema.Struct({ boss: Schema.String, assignment: Schema.String, markedReady: Schema.Boolean })),
    message: Schema.optionalKey(Schema.String),
  }),
]);

const MarkBossReadyOutput = Schema.Struct({
  outcome: Schema.Literals(["unchanged", "ready"]),
  boss: Schema.String,
  message: Schema.String,
});

const PostRaidRosterOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("none"), raid: Schema.Finite, label: Schema.String, message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("confirmed"), raid: Schema.Finite, label: Schema.String, roster: Schema.String, card: Schema.optionalKey(Schema.String) }),
]);

function prepContract<const Name extends AgentToolName, Input extends Contract["input"], Output extends Schema.Codec<unknown, Schema.JsonObject>>(spec: {
  name: Name;
  description: string;
  input: Input;
  output: Output;
  invalid: string;
}) {
  const { name, description, input, output, invalid } = spec;

  return defineAgentContract({
    name, description, input, output,
    parameters: strictParameters(input),
    chat: { arguments: "required", invalid },
    decodeOptions: strictFields,
    failure: RaidPrepRefusal,
    annotations: { readOnly: AGENT_TOOLS[name].access === "read", destructive: false, idempotent: true, openWorld: false },
  });
}

export const raidPlanContract = prepContract({
  name: "raid_plan",
  description: "Read the raid plan for the caller, like /raid plan: the brief link, the bosses with plans and the caller's own assignments. Give boss for one boss's thread and assignment, raid for another raid than the next. Read it before mark_boss_ready.",
  invalid: RAID_PLAN_INVALID_MESSAGE,
  input: RaidPlanInput,
  output: RaidPlanOutput,
});

export const markBossReadyContract = prepContract({
  name: "mark_boss_ready",
  description: "Mark a boss plan as read for the caller, like /raid ready. Give the boss name. Only ready is saved; unchanged means it was marked already. Read raid_plan first.",
  invalid: MARK_BOSS_READY_INVALID_MESSAGE,
  input: MarkBossReadyInput,
  output: MarkBossReadyOutput,
});

export const postRaidRosterContract = prepContract({
  name: "post_raid_roster",
  description: "Look up the officer-confirmed roster of a raid, like /raid roster, for the next raid unless raid is given. Any raid rank can read it, and the answer is private. Nothing posts signups. An officer or the GM also refreshes the one official card in #official-raids; it never posts in #raid and never adds a copy. With no confirmed roster, say so: officers confirm it from the proposal in #chief-of-staff.",
  invalid: POST_RAID_ROSTER_INVALID_MESSAGE,
  input: PostRaidRosterInput,
  output: PostRaidRosterOutput,
});

export const raidPlanAction = implement(raidPlanContract, args => Effect.gen(function*() {
  const jobs = yield* RaidPrep;

  if (!(yield* jobs.canPrepare())) return yield* Effect.fail({ error: NOT_RAIDER });

  if (args.boss !== undefined) {
    const found = yield* jobs.findBoss(args.boss, args.raid);
    const details = found === null ? null : yield* jobs.bossPlan(found);

    if (found === null || details === null || details.thread === null) return { plan: null, message: "No plan is posted yet for this boss." };
    const mine = yield* jobs.assignment(found);

    return { raid: found.raid, boss: details.boss, thread: details.thread, yourAssignment: mine?.assignment ?? null, markedReady: mine?.markedReady ?? false };
  }

  const raid = yield* jobs.raid(args.raid);

  if (raid === null) return yield* Effect.fail({ error: NO_RAID });
  const { brief, assignments, bosses } = yield* jobs.overview(raid.id);

  const summary = {
    raid: raid.id,
    label: jobs.label(raid),
    starts_at: raid.starts_at,
    brief,
    bossesWithPlans: bosses,
    yourAssignments: assignments,
  };

  return brief === null ? { ...summary, message: "No plan is posted yet for this raid." } : summary;
}));

export const markBossReadyAction = implement(markBossReadyContract, args => Effect.gen(function*() {
  const jobs = yield* RaidPrep;

  if (!(yield* jobs.canPrepare())) return yield* Effect.fail({ error: `${NOT_RAIDER} Nothing was changed.` });
  const found = yield* jobs.findBoss(args.boss, args.raid);

  if (found === null) return yield* Effect.fail({ error: "I cannot find that boss on a raid. Read raid_plan and check the name. Nothing was changed." });
  const outcome = yield* jobs.markReady(found);

  if (outcome === "ok") return { outcome: "ready", boss: found.boss, message: `Marked ${found.boss} ready.` } as const;

  if (outcome === "duplicate") return { outcome: "unchanged", boss: found.boss, message: "That plan was marked read already. Nothing was changed." } as const;

  return yield* Effect.fail({
    error: Match.value(outcome).pipe(
      Match.when("no_plan", () => "No plan is posted yet for this boss. Nothing was changed."),
      Match.when("not_member", () => `${NOT_RAIDER} Nothing was changed.`),
      Match.orElse(() => "I cannot find that boss. Nothing was changed."),
    ),
  });
}));

export const postRaidRosterAction = implement(postRaidRosterContract, args => Effect.gen(function*() {
  const jobs = yield* RaidPrep;
  const raid = yield* jobs.raid(args.raid);

  if (raid === null) return yield* Effect.fail({ error: NO_RAID });

  if (yield* jobs.isHeld(raid.id)) return yield* Effect.fail({ error: "That raid is still held. Its roster stays private until its card posts. Nothing was posted." });

  if (!(yield* jobs.canReadRoster(raid))) return yield* Effect.fail({ error: "Only Raiders, Trials, Reserves, Officers and the GM can see the roster. Nothing was posted." });
  const confirmed = yield* jobs.confirmedRoster(raid);

  if (confirmed === null) {
    return {
      outcome: "none",
      raid: raid.id,
      label: jobs.label(raid),
      message: "No roster is confirmed yet. Officers confirm it from the proposal in #chief-of-staff, then it goes up in #official-raids. Nothing was posted.",
    } as const;
  }

  const reply = { outcome: "confirmed", raid: raid.id, label: jobs.label(raid), roster: confirmed.lines } as const;

  return (yield* jobs.isOfficer()) ? { ...reply, card: yield* confirmed.publishCard() } : reply;
}));
