import type { AiRunOptions, ApplicationAi, TextInput } from "@tiger/core/application";
import { runDecisionModel, type DecisionInput } from "@tiger/core/decision-model";
import {
  runTextModel,
  type ModelUsagePort,
  type TextModelAi,
  type TextModelOutput,
  type TextModelReservation,
} from "@tiger/core/text-model";
import * as Effect from "effect/Effect";
import { withinEffect } from "../loop-limits.ts";
import { ModelUsageStore } from "../stores/model-usage-store.ts";

export const modelUsagePort = {
  reservePrimaryCall: (limit, id, nowMs) =>
    Effect.flatMap(ModelUsageStore, store => store.reservePrimaryCall(limit, id, nowMs)),
  recordUsage: (day, feature, inputTokens, outputTokens) =>
    Effect.flatMap(ModelUsageStore, store => store.recordUsage(day, feature, inputTokens, outputTokens)),
  countFallback: (hour, reason) =>
    Effect.flatMap(ModelUsageStore, store => store.countFallback(hour, reason)),
} satisfies ModelUsagePort<ModelUsageStore>;

const timed = <A, E, R>(call: Effect.Effect<A, E, R>, timeoutMs?: number): Effect.Effect<A | null, E, R> =>
  timeoutMs === undefined ? call : withinEffect<A | null, E, R>(call, Date.now() + timeoutMs, () => null);

export const runDecisionModelWithUsage = (
  ai: ApplicationAi,
  model: string,
  input: DecisionInput,
  options: AiRunOptions,
  timeoutMs?: number,
): Effect.Effect<object | null, Error, ModelUsageStore> =>
  timed(runDecisionModel(ai, model, input, options, modelUsagePort), timeoutMs);

export const runTextModelWithUsage = (
  ai: TextModelAi,
  model: string,
  input: TextInput,
  options: AiRunOptions,
  reservation: TextModelReservation = {},
  timeoutMs?: number,
): Effect.Effect<TextModelOutput | null, Error, ModelUsageStore> =>
  timed(runTextModel(ai, model, input, options, modelUsagePort, reservation), timeoutMs);
