import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  BENCH_WINDOW_MINUTES,
  type BenchInput,
  type BenchMark,
  type BenchOutcome,
} from "../stores/loot-records-store.ts";
import { defineAgentContract } from "./agent.ts";
import type { Chat } from "./chat-tool.ts";
import { implement, Refusal, refuse, strictFields, type Operation } from "./contract.ts";
import { Snowflake } from "./discord-id.ts";
import { strictParameters } from "./effect-parameters.ts";
import { type OfficerCheck, RaidId, requireOfficer } from "./raid-common.ts";

const WRITE = { readOnly: false } as const;

const INVALID_MARK_BENCH = "Give the raid id and the member's Discord id; fromMinute, toMinute and remove are optional. Nothing was changed.";

const MarkBenchInput = Schema.Struct({
  raid: RaidId,
  memberId: Snowflake,
  fromMinute: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: BENCH_WINDOW_MINUTES - 1 }))),
  toMinute: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BENCH_WINDOW_MINUTES }))),
  remove: Schema.optionalKey(Schema.Boolean),
});

const MarkBenchOutput = Schema.Struct({
  outcome: Schema.Literals(["marked", "removed"]),
  line: Schema.String,
  message: Schema.String,
});

type BenchRefusalOutcome = Exclude<BenchOutcome["outcome"], "marked" | "removed">;

type BenchRefusals = Readonly<Record<BenchRefusalOutcome, string>>;

export interface OfficerBenchOperations {
  readonly markBench: (input: Omit<BenchInput, "now">) => Operation<BenchOutcome>;
  readonly removeAndRecount: (input: { readonly raidId: number; readonly memberId: string }) => Operation<BenchChange>;
  readonly recount: (raid: number, memberId: string) => Operation<boolean>;
}

export type BenchChangeInput =
  | { readonly action: "remove"; readonly raidId: number; readonly memberId: string }
  | { readonly action: "mark"; readonly raidId: number; readonly memberId: string; readonly fromMinute: number | null; readonly toMinute: number | null };

export type BenchChange =
  | { readonly outcome: "marked" | "removed"; readonly mark: BenchMark; readonly recounted: boolean }
  | { readonly outcome: BenchRefusalOutcome };

export interface OfficerBenchJobs extends OfficerCheck, OfficerBenchOperations {
  readonly benchLine: (mark: BenchMark) => string;
  readonly refusals: BenchRefusals;
  readonly recounted: string;
}

export function changeBench(operations: OfficerBenchOperations, input: BenchChangeInput): Operation<BenchChange> {
  return Effect.gen(function*() {
    const { raidId, memberId } = input;

    if (input.action === "remove") return yield* operations.removeAndRecount({ raidId, memberId });
    const result = yield* operations.markBench({ raidId, memberId, fromMinute: input.fromMinute, toMinute: input.toMinute });

    if (!("mark" in result)) return result;

    const recounted = yield* operations.recount(raidId, memberId);

    return { outcome: result.outcome, mark: result.mark, recounted };
  });
}

export class OfficerBench extends Context.Service<OfficerBench, OfficerBenchJobs>()("tiger/capabilities/OfficerBench") {}

const markBenchContract = defineAgentContract({
  name: "mark_bench",
  description: "Mark a member on the bench of a raid, like /officer raid bench, or take them off with remove true. Give the raid id and the member's Discord id; fromMinute and toMinute count from the raid's scheduled start (default the whole raid window, 120 minutes at most). Bench time counts toward the 60 minutes of a credited raid, and a minute in the raid and on the bench counts once. Any officer or the GM.",
  parameters: strictParameters(MarkBenchInput),
  chat: { arguments: "required", invalid: INVALID_MARK_BENCH } as const satisfies Chat,
  input: MarkBenchInput,
  decodeOptions: strictFields,
  output: MarkBenchOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const markBenchAction = implement(markBenchContract, args => Effect.gen(function*() {
  const jobs = yield* OfficerBench;

  yield* requireOfficer(jobs);

  const change: BenchChangeInput = args.remove === true
    ? { action: "remove", raidId: args.raid, memberId: args.memberId }
    : {
      action: "mark",
      raidId: args.raid,
      memberId: args.memberId,
      fromMinute: args.fromMinute ?? null,
      toMinute: args.toMinute ?? null,
    };

  const result = yield* changeBench(jobs, change);

  if (!("mark" in result)) return yield* refuse(`${jobs.refusals[result.outcome]} Nothing was changed.`);

  return {
    outcome: result.outcome,
    line: jobs.benchLine(result.mark),
    message: `${result.outcome === "removed" ? "Taken off the bench." : "Bench saved."}${result.recounted ? ` ${jobs.recounted}` : ""}`,
  } as const;
}));
