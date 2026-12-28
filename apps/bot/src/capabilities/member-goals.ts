import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WARCRAFT_LOGS_MEMBER_ACCESS } from "./warcraftlogs-access.ts";
import type { Chat } from "./chat-tool.ts";
import { defineContract, implement, type Operation } from "./contract.ts";
import { emptyParameters, IgnoredArguments, trimmedCodePoints } from "./effect-parameters.ts";
import { RaidId } from "./raid-common.ts";
import { GOAL_METRICS, GOAL_STATES } from "../stores/member-goal-store.ts";
import { logContract, LogRefusal } from "./warcraftlogs.ts";

export const NAMED_METRICS: ReadonlySet<string> = new Set(["cooldown_uses", "casts_per_minute", "uptime"]);

const Metric = Schema.Literals(GOAL_METRICS);

const State = Schema.Literals(GOAL_STATES);

export const GoalLine = Schema.Struct({
  goalId: Schema.String, character: Schema.String, boss: Schema.String, metric: Metric, name: Schema.NullOr(Schema.String),
  direction: Schema.Literals(["at_least", "at_most"]), target: Schema.Finite, before: Schema.Finite, state: State, now: Schema.NullOr(Schema.Finite),
});

export type GoalLine = typeof GoalLine.Type;

const SaveInput = Schema.Struct({
  boss: trimmedCodePoints(1, 60),
  metric: Metric,
  target: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
  name: Schema.optionalKey(trimmedCodePoints(1, 60)),
  player: Schema.optionalKey(trimmedCodePoints(1, 40)),
  raid: Schema.optionalKey(RaidId),
}).check(Schema.makeFilter(input => !NAMED_METRICS.has(input.metric) || input.name !== undefined));

export type SaveGoalInput = typeof SaveInput.Type;

export class MemberGoals extends Context.Service<MemberGoals, {
  readonly refusal: () => Operation<LogRefusal | null>;
  readonly save: (input: SaveGoalInput) => Operation<GoalLine, LogRefusal>;
  readonly list: () => Operation<{ readonly goals: readonly GoalLine[]; readonly messages: "on" | "off" }>;
  readonly drop: (id: string) => Operation<boolean>;
}>()("tiger/capabilities/MemberGoals") {}

const jobsFor = Effect.gen(function*() {
  const jobs = yield* MemberGoals;
  const refused = yield* jobs.refusal();

  if (refused !== null) return yield* Effect.fail(refused);

  return jobs;
});

const saveGoalContract = logContract({
  name: "save_goal",
  description: "Save one measurable goal for the caller, only after they said yes to that exact goal in this chat. Never save one for another member, and never on your own. After a later raid with that boss the bot checks it from the log and sends the caller one private note. metric is one of cooldown_uses, casts_per_minute, uptime (own buff or debuff, %), active_percent, combat_potions, overheal_percent, seconds_low_mana (seconds under 20% mana) and parse (damage dealers). name is the spell in the log for cooldown_uses, casts_per_minute and uptime. overheal_percent and seconds_low_mana are at most the target, the others at least. The current value is read from boss in raid (default the latest logged raid). At most 3 open goals. Only in a DM.",
  input: SaveInput,
  invalid: "Give boss, metric, target and, for cooldown_uses, casts_per_minute and uptime, the spell name. Nothing was saved.",
  output: Schema.Struct({ outcome: Schema.Literal("saved"), goal: GoalLine }),
});

export const saveGoalAction = implement(saveGoalContract, args => Effect.gen(function*() {
  const jobs = yield* jobsFor;

  return { outcome: "saved" as const, goal: yield* jobs.save(args) };
}));

const myGoalsContract = defineContract({
  name: "my_goals",
  description: "List the caller's own goals: the open ones and the latest checked ones, with the value when saved and the value at the check. Only the caller's goals. messages says whether the bot sends goal notes (set_my_settings goalMessages). Only in a DM.",
  access: WARCRAFT_LOGS_MEMBER_ACCESS.my_goals,
  parameters: emptyParameters(),
  chat: { arguments: "none" } as const satisfies Chat,
  input: IgnoredArguments,
  output: Schema.Struct({ goals: Schema.Array(GoalLine), messages: Schema.Literals(["on", "off"]) }),
  failure: LogRefusal,
  annotations: { readOnly: true },
});

export const myGoalsAction = implement(myGoalsContract, () => Effect.gen(function*() {
  const jobs = yield* jobsFor;

  return yield* jobs.list();
}));

const dropGoalContract = logContract({
  name: "drop_goal",
  description: "Drop one of the caller's own open goals, when they ask. goalId is from my_goals. Only in a DM.",
  input: Schema.Struct({ goalId: trimmedCodePoints(1, 40) }),
  invalid: "Give the goalId from my_goals. Nothing was changed.",
  output: Schema.Struct({ outcome: Schema.Literal("dropped") }),
});

export const dropGoalAction = implement(dropGoalContract, ({ goalId }) => Effect.gen(function*() {
  const jobs = yield* jobsFor;

  if (!(yield* jobs.drop(goalId))) return yield* Effect.fail({ error: "That is not one of the caller's open goals. Read my_goals. Nothing was changed." });

  return { outcome: "dropped" as const };
}));
