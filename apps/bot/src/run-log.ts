import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";

const decodeRunId = Schema.decodeUnknownOption(Snowflake);

const failureCode = Schema.Union([
  Schema.Literals(["invalid_data", "unknown", "timeout", "feed_invalid_xml", "feed_invalid_data", "feed_body", "subrequest_limit",
    "connection_limit", "network", "storage", "lease_lost", "record_missing", "request_busy", "queue_refused", "defect"]),
  Schema.String.check(Schema.isPattern(/^(discord|feed)_http_[1-5]\d{2}$/u)),
  Schema.String.check(Schema.isPattern(/^database:(locked|busy|constraint|overloaded|limit|timeout|reset|network|internal|schema|other)$/u)),
]);

const failure = failureCode.pipe(
  Schema.catchDecoding(() => Effect.succeedSome("unknown" as const)),
  Schema.withDecodingDefaultKey(Effect.succeed("unknown" as const)),
);

const optionalFailure = Schema.optional(Schema.UndefinedOr(failureCode).pipe(
  Schema.catchDecoding(() => Effect.succeedSome("unknown" as const)),
));

const delivery = Schema.Struct({
  event: Schema.Literal("bot_run_delivery"),
  outcome: Schema.Literals(["done", "busy", "gone", "blocked", "closed", "retry", "lease_lost"]),
  attempt: Schema.optional(Schema.Int),
  elapsed_ms: Schema.optional(Schema.Int),
  delay_seconds: Schema.optional(Schema.Finite),
  reason: Schema.optional(Schema.Literals(["request_busy", "queue_refused", "record_missing", "store_failed", "queue_failed", "work_failed", "interrupted", "defect"])),
  step: Schema.optional(Schema.Literals(["work", "finish"])),
  error: optionalFailure,
});

export type DeliveryOutcome = typeof delivery.Type["outcome"];

const runEvent = Schema.Union([
  delivery,
  Schema.Struct({ event: Schema.Literal("bot_run_queued"), outcome: Schema.Literals(["queued", "duplicate"]) }),
  Schema.Struct({ event: Schema.Literal("bot_run_queue_failed"), error: failure }),
  Schema.Struct({ event: Schema.Literal("bot_run_attempt"), attempt: Schema.Int, since_start_ms: Schema.Int }),
  Schema.Struct({ event: Schema.Literal("bot_run_heartbeat"), outcome: Schema.Literals(["lost", "failed"]), error: optionalFailure }),
  Schema.Struct({ event: Schema.Literal("bot_run_progress"), outcome: Schema.Literals(["posted", "edited", "failed"]), error: optionalFailure }),
  Schema.Struct({ event: Schema.Literal("bot_run_reply"), kind: Schema.Literals(["answer", "failed", "capped"]), message: Schema.Literals(["posted", "edited", "kept"]), parts: Schema.Int, images: Schema.Int }),
  Schema.Struct({ event: Schema.Literal("bot_run_wake_failed"), error: failure }),
  Schema.Struct({ event: Schema.Literal("bot_run_failure_reply"), outcome: Schema.Literals(["sent", "skipped", "abandoned", "lease_lost", "retry"]), error: optionalFailure }),
  Schema.Struct({ event: Schema.Literal("bot_run_repair"), outcome: Schema.Literals(["requeued", "reopened", "failed"]), error: optionalFailure }),
]);

export type RunEvent = typeof runEvent.Type;

const decodeRunEvent = Schema.decodeUnknownSync(runEvent);

const ERROR_OUTCOMES = new Set(["failed", "abandoned"]);

const WARN_OUTCOMES = new Set(["retry", "lease_lost", "lost"]);

export function runLine(runId: string, input: RunEvent): string {
  const event = decodeRunEvent(input);

  const name = event.event === "bot_run_repair" && event.outcome === "failed" ? "bot_run_repair_failed"
    : event.event === "bot_run_failure_reply" && event.outcome === "abandoned" ? "bot_run_failure_reply_abandoned"
    : event.event;

  return JSON.stringify({ ...event, event: name, run_id: Option.getOrElse(decodeRunId(runId), () => "invalid") });
}

function levelOf(event: RunEvent): "info" | "warn" | "error" {
  const outcome = "outcome" in event ? event.outcome : "";

  if (event.event.endsWith("_failed") || ERROR_OUTCOMES.has(outcome)) return "error";

  return WARN_OUTCOMES.has(outcome) ? "warn" : "info";
}

export function writeRunEvent(runId: string, event: RunEvent): void {
  try {
    console[levelOf(event)](runLine(runId, event));
  } catch {
  }
}

export class RunLog extends Context.Service<RunLog, { readonly emit: (runId: string, event: RunEvent) => Effect.Effect<void> }>()("tiger/bot/RunLog") {}

export const workerRunLog = RunLog.of({ emit: (runId, event) => Effect.sync(() => writeRunEvent(runId, event)) });
