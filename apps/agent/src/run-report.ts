import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { TelemetryService } from "@tiger/core/telemetry";
import type { BotRunLimit } from "@tiger/core/pi-bot";

const decodeCount = Schema.decodeUnknownOption(Schema.Finite);

export interface ReportStorage {
  get(key: string): Promise<Schema.Json | undefined>;
  put(key: string, value: boolean): Promise<void>;
}

interface RunSummary {
  readonly elapsedMs: number;
  readonly limit: BotRunLimit | undefined;
  readonly replied: boolean;
}

export function createRunReporter(): (storage: ReportStorage, telemetry: TelemetryService, run: RunSummary) => Promise<void> {
  let pending: Promise<void> | undefined;

  return (storage, telemetry, run) => {
    if (pending !== undefined) return pending;

    const work = reportRun(storage, telemetry, run).finally(() => {
      if (pending === work) pending = undefined;
    });

    pending = work;

    return work;
  };
}

export async function reportRun(storage: ReportStorage, telemetry: TelemetryService, run: RunSummary): Promise<void> {
  if (await storage.get("reported")) return;

  const count = async (key: string): Promise<number | undefined> => {
    return Option.getOrUndefined(decodeCount(await storage.get(key)));
  };

  const outcome = run.limit !== undefined || await storage.get("aborted") === true ? "budget" : run.replied ? "reply" : "error";
  const rounds = await count("modelCalls") ?? 0;
  const toolCalls = await count("toolCalls") ?? 0;

  await storage.put("reported", true);
  telemetry.event("agent_run_finished", { outcome, limit: run.limit, duration_ms: Math.max(0, Math.round(run.elapsedMs)), rounds, tool_calls: toolCalls });

  if (outcome === "error") telemetry.failure("agent", "run", "no_reply");
}
