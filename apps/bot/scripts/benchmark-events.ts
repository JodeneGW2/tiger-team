import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { eventPerformanceRuntime, type EventPerformanceSettings } from "../test/events-performance-runtime.ts";

type RequestSample = Awaited<ReturnType<Awaited<ReturnType<typeof eventPerformanceRuntime>>["request"]>>;

const { values } = parseArgs({ options: { "save-worker": { type: "boolean" }, baseline: { type: "string" }, case: { type: "string" }, bootstrap: { type: "boolean" } } });

const baseline = values.baseline === undefined ? undefined : await readFile(values.baseline, "utf8");

const cases: readonly (EventPerformanceSettings & { readonly name: string })[] = [
  { name: "empty-no-delay", rows: 0 },
  { name: "empty-auth-delay", rows: 0, discordDelay: 40 },
  { name: "one", rows: 1, discordDelay: 40, objectDelay: 20 },
  { name: "25", rows: 25, discordDelay: 40, objectDelay: 20 },
  { name: "100", rows: 100, discordDelay: 40, objectDelay: 20 },
  { name: "history-private", rows: 100, history: true, privateEvery: 5, discordDelay: 40, objectDelay: 20 },
];

for (const workload of cases) {
  if (values.case !== undefined && workload.name !== values.case) continue;
  const candidate = await eventPerformanceRuntime(workload);
  const sides = [{ name: "candidate", fixture: candidate }];

  if (baseline !== undefined) sides.unshift({ name: "baseline", fixture: await eventPerformanceRuntime(workload, baseline) });

  try {
    if (values["save-worker"] === true) {
      await mkdir("/tmp/tiger-performance", { recursive: true });
      await writeFile("/tmp/tiger-performance/baseline-worker.mjs", candidate.script);
    }

    const results = [];

    for (const side of sides) {
      const cold = await side.fixture.request();

      assert.equal(cold.status, 200);
      results.push({ side, cold: { ...cold, events: cold.events.length }, samples: Array<{
        milliseconds: number; status: number; bytes: number; discordCalls: number; reads: number; peak: number; events: number;
      }>(), startup: Array<{ milliseconds: number; discordCalls: number; reads: number; events: number; bytes: number; errors: number; phases: readonly number[] }>() });
    }

    for (let sample = 0; sample < 5; sample++) {
      for (const result of sample % 2 === 0 ? results : [...results].reverse()) {
        const response = await result.side.fixture.request();

        assert.equal(response.status, 200);
        assert.equal(response.events.length, workload.rows - (workload.privateEvery === undefined ? 0 : Math.ceil(workload.rows / workload.privateEvery)));
        result.samples.push({ ...response, events: response.events.length });
      }
    }

    if (workload.rows <= 1 || workload.name === "100") {
      for (let sample = 0; sample < 5; sample++) {
        for (const result of sample % 2 === 0 ? results : [...results].reverse()) {
          const start = performance.now();
          const responses: RequestSample[] = [];

          if (values.bootstrap === true && result.side.name === "candidate") {
            responses.push(await result.side.fixture.request("/events/api/bootstrap"));
          } else {
            responses.push(await result.side.fixture.request("/events/api/session"));
            responses.push(await result.side.fixture.request());
            responses.push(await result.side.fixture.request("/events/api/google/status"));
          }

          for (const response of responses) assert.equal(response.status, 200);
          const events = responses.find(response => response.reads > 0 || response.bootstrap !== null)?.events ?? [];
          assert.equal(events.length, workload.rows);
          result.startup.push({ milliseconds: performance.now() - start, discordCalls: responses.reduce((count, response) => count + response.discordCalls, 0),
            reads: responses.reduce((count, response) => count + response.reads, 0), events: events.length,
            bytes: responses.reduce((count, response) => count + response.bytes, 0), errors: 0, phases: responses.map(response => response.milliseconds) });
        }
      }
    }

    for (const result of results) {
      const sorted = result.samples.map(sample => sample.milliseconds).sort((a, b) => a - b);

      console.log(JSON.stringify({ name: workload.name, side: result.side.name, workload, errors: 0, cold: result.cold,
        median: sorted[2], range: [sorted[0], sorted[4]], samples: result.samples }));

      if (result.startup.length > 0) {
        const times = result.startup.map(sample => sample.milliseconds).sort((a, b) => a - b);

        console.log(JSON.stringify({ name: workload.name + "-startup", side: result.side.name, median: times[2], range: [times[0], times[4]], samples: result.startup }));
      }
    }
  } finally { await Promise.all(sides.map(side => side.fixture.runtime.dispose())); }
}
