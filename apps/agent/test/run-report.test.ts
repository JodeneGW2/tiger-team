import assert from "node:assert/strict";
import { test } from "node:test";
import type { TelemetryService } from "@tiger/core/telemetry";
import { createRunReporter, reportRun, type ReportStorage } from "../src/run-report.ts";

function fixture(failRead: { value: boolean }) {
  const saved = new Map<string, boolean | number>([["modelCalls", 2], ["toolCalls", 1], ["expires", Date.now() + 1_000]]);
  const events: string[] = [];

  const storage: ReportStorage = {
    async get(key) {
      if (failRead.value && key === "toolCalls") throw new Error("Storage read failed.");

      return saved.get(key);
    },
    async put(key, value) { saved.set(key, value); },
  };

  const telemetry: TelemetryService = {
    event: name => { events.push(name); },
    failure: (_area, _step, code) => { events.push(`failure:${code}`); },
    step: (_area, _step, run) => run(),
  };

  return { storage, telemetry, events, saved };
}

test("a failed storage read leaves the run unreported, so the next poll reports it once", async () => {
  const failRead = { value: true };
  const { storage, telemetry, events, saved } = fixture(failRead);
  const run = { elapsedMs: 1_000, limit: undefined, replied: true };

  await assert.rejects(reportRun(storage, telemetry, run), /Storage read failed/u);
  assert.equal(saved.has("reported"), false);
  assert.deepEqual(events, []);

  failRead.value = false;
  await reportRun(storage, telemetry, run);
  await reportRun(storage, telemetry, run);

  assert.deepEqual(events, ["agent_run_finished"]);
});

test("reportRun emits the measured elapsedMs directly instead of deriving duration from wall-clock expires", async () => {
  const saved = new Map<string, boolean | number>([["modelCalls", 3], ["toolCalls", 2], ["expires", Date.now() + 600_000]]);
  const recorded: Array<{ readonly name: string; readonly fields: Parameters<TelemetryService["event"]>[1] }> = [];

  const storage: ReportStorage = {
    async get(key) { return saved.get(key); },
    async put(key, value) { saved.set(key, value); },
  };

  const telemetry: TelemetryService = {
    event: (name, fields) => { recorded.push({ name, fields }); },
    failure: () => undefined,
    step: (_area, _step, run) => run(),
  };

  await reportRun(storage, telemetry, { elapsedMs: 1_234.6, limit: undefined, replied: true });

  assert.deepEqual(recorded, [{
    name: "agent_run_finished",
    fields: { outcome: "reply", limit: undefined, duration_ms: 1_235, rounds: 3, tool_calls: 2 },
  }]);

  saved.delete("reported");
  recorded.length = 0;
  await reportRun(storage, telemetry, { elapsedMs: -50, limit: "time", replied: false });

  assert.deepEqual(recorded, [{
    name: "agent_run_finished",
    fields: { outcome: "budget", limit: "time", duration_ms: 0, rounds: 3, tool_calls: 2 },
  }]);
});

test("concurrent terminal polls emit one completion event and at most one failure event", async () => {
  for (const replied of [true, false]) {
    const saved = new Map<string, boolean | number>([["modelCalls", 1], ["toolCalls", 0]]);
    const events: string[] = [];
    let waiting = 0;
    let release: () => void = () => {};

    const barrier = new Promise<void>(resolve => { release = resolve; });

    const storage: ReportStorage = {
      async get(key) {
        const value = saved.get(key);

        if (key === "reported") {
          waiting++;

          if (waiting === 2) release();

          await Promise.race([barrier, new Promise(resolve => setTimeout(resolve, 30))]);
        }

        return value;
      },
      async put(key, value) { saved.set(key, value); },
    };

    const telemetry: TelemetryService = {
      event: name => { events.push(name); },
      failure: (_area, _step, code) => { events.push(`failure:${code}`); },
      step: (_area, _step, run) => run(),
    };

    const run = { elapsedMs: 500, limit: undefined, replied };
    const report = createRunReporter();
    await Promise.all([report(storage, telemetry, run), report(storage, telemetry, run)]);

    assert.deepEqual(events, replied ? ["agent_run_finished"] : ["agent_run_finished", "failure:no_reply"]);
  }
});
