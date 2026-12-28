import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { applicationDigest } from "../src/application-security.ts";
import { eventPerformanceRuntime } from "../test/events-performance-runtime.ts";

const { values } = parseArgs({ options: { baseline: { type: "string" }, "expected-permission-reads": { type: "string", default: "6" } } });

const baseline = values.baseline === undefined ? undefined : await readFile(values.baseline, "utf8");

const expectedReads = Number(values["expected-permission-reads"]);

assert.ok(Number.isInteger(expectedReads) && expectedReads > 0);

const settings = { rows: 0, officer: true, discordDelay: 40 };

const candidate = await eventPerformanceRuntime(settings);

const sides = [{ name: "candidate", fixture: candidate, expectedReads }];

if (baseline !== undefined) sides.unshift({ name: "baseline", fixture: await eventPerformanceRuntime(settings, baseline), expectedReads: 14 });

type WriteSample = Awaited<ReturnType<typeof candidate.requestWrite>>;

const results = sides.map(side => ({ side, samples: Array<WriteSample>() }));

try {
  for (let index = 0; index < 6; index++) {
    const key = `native-create-benchmark-${index}`;
    const id = (await applicationDigest(`event:400000000000000001:${key}:0`)).slice(0, 16);

    const input = { title: `Fixture dungeon ${index}`, description: "Synthetic run", startsAt: "2026-11-15T00:00:00.000Z",
      endsAt: "2026-11-15T01:00:00.000Z", timeZone: "America/Chicago", reminder: false };

    for (const result of index % 2 === 0 ? results : [...results].reverse()) {
      const response = await result.side.fixture.requestWrite("/events/api/dungeons", JSON.stringify(input), "POST", key);

      assert.equal(response.status, 201);
      assert.ok(response.event);
      assert.equal(response.event.id, id);
      assert.equal(response.event.kind, "dungeon");
      assert.equal(response.event.channelId, "300000000000000001");
      assert.equal(response.event.status, "published");
      assert.equal(response.event.title, input.title);
      assert.equal(response.event.capacity, 5);
      assert.equal(response.event.attendees.length, 0);
      assert.deepEqual(response.event.options.map(option => [option.id, option.capacity]), [["tank", 1], ["healer", 1], ["dps", 3]]);
      assert.equal(response.permissionReads, result.side.expectedReads);

      if (index === 0) console.log(JSON.stringify({ side: result.side.name, cold: { ...response, event: { id, version: response.event.version } }, errors: 0 }));
      else result.samples.push(response);
    }
  }

  for (const result of results) {
    const times = result.samples.map(sample => sample.milliseconds).sort((a, b) => a - b);

    console.log(JSON.stringify({ side: result.side.name, workload: settings, median: times[2], range: [times[0], times[4]], errors: 0,
      samples: result.samples.map(sample => ({ ...sample, event: sample.event === null ? null : { id: sample.event.id, version: sample.event.version } })) }));
  }
} finally { await Promise.all(sides.map(side => side.fixture.runtime.dispose())); }
