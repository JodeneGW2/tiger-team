import { TestDatabase, TestStoresLayer } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import { vi } from "vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { type CountingD1, type D1Counts } from "../../../../packages/core/test/data-test-adapter.ts";
import { processRaidJob, runRaidMaintenance, type RaidJobEnv } from "../../src/raid-jobs.ts";
import { JobsStore } from "../../src/stores/jobs-store.ts";
import { noopTelemetry } from "@tiger/core/telemetry";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb } from "../run-effect.ts";

const SECRET = "test-form-secret-at-least-32-chars!";

const APP = "100000000000000001";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000001";

const REVIEW_CH = "300000000000000002";

const OFF_CH = "300000000000000003";

const THREAD = "400000000000000001";

const LEAD = "500000000000000001";

const RAIDER = "500000000000000002";

const expectPromiseCounts = <A>(counted: CountingD1, expected: D1Counts, run: () => Promise<A>): Effect.Effect<A> =>
  Effect.promise(async () => {
    const { value, counts } = await counted.measure(run);
    assert.deepStrictEqual(counts, expected);

    return value;
  });

const makeEnv = (db: D1Database): WithDb<RaidJobEnv> => ({
  PUBLIC_SITE_ORIGIN: "https://tiger.example.test",
  DB: db,
  JOBS: { async send() {} },
  DISCORD_BOT_TOKEN: "tok",
  DISCORD_APPLICATION_ID: APP,
  DISCORD_GUILD_ID: GUILD,
  DISCORD_RAID_CHANNEL_ID: CHANNEL,
  DISCORD_REVIEW_CHANNEL_ID: REVIEW_CH,
  DISCORD_OFFICERS_CHANNEL_ID: OFF_CH,
  FORM_SECRET: SECRET,
  AI: { async run() { return { response: { draft: "D", public_summary: "P" } }; } },
  AI_GATEWAY_NAME: "gw",
  AI_REVIEW_MODEL: "m",
});

const makeTransport = (): typeof fetch => {
  let msgSeq = 700_000_000_000_000_000n;

  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url.endsWith("/threads/active")) return new Response(JSON.stringify({ threads: [] }), { status: 200 });

    if (url.endsWith("/threads") && method === "POST") return new Response(JSON.stringify({ id: THREAD, name: "Hyjal review · raid-1" }), { status: 200 });

    if (url.includes(`/channels/${THREAD}`) && method === "PATCH" && !url.includes("/messages")) return new Response(JSON.stringify({ id: THREAD, name: "Hyjal" }), { status: 200 });

    if (method === "GET" && url.includes("/messages")) return new Response(JSON.stringify([]), { status: 200 });

    if (method === "POST" || method === "PATCH") {
      msgSeq += 1n;

      return new Response(JSON.stringify({ id: String(msgSeq) }), { status: 200 });
    }

    return new Response(JSON.stringify({}), { status: 200 });
  };
};

layer(TestStoresLayer, { buildPerTest: true })("Raid job store", suite => {
  suite.effect("runs the raid job store paths", () => {
    const transport = makeTransport();
    const original = globalThis.fetch;

    return Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;
      globalThis.fetch = transport;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Lead', 'officer', '[\"raid_lead\"]', '2026-01-01T00:00:00Z')").run(LEAD);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Raider', 'raider', '2026-01-01T00:00:00Z')").run(RAIDER);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'One', 'Warrior', 'Protection', 'tank', 1)").run(LEAD);
      database.prepare("INSERT INTO raids (starts_at, ends_at, instance, size, is_optional, status) VALUES ('2099-12-14T02:00:00Z', '2099-12-14T04:00:00Z', 'Hyjal Summit', 20, 0, 'planned')").run();
      database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', '2026-01-01T00:00:00Z')").run(LEAD);
      database.prepare("INSERT INTO raid_bosses (raid_id, boss, status, pulls, position) VALUES (1, 'Rage Winterchill', 'killed', 1, 1)").run();

      const env = makeEnv(counted);
      const actor = { member_id: "raid-automation" } as const;
      vi.useFakeTimers({ toFake: ["Date"] });

      const scheduleSteps = [
        { at: "2099-12-01T00:00:00Z", runId: null },
        { at: "2099-12-14T01:30:00Z", runId: null },
        { at: "2099-12-14T01:45:00Z", runId: "raid_card:1" },
        { at: "2099-12-14T02:00:00Z", runId: null },
        { at: "2099-12-14T03:50:00Z", runId: "raid_last_pull_officers:1" },
        { at: "2099-12-14T04:01:00Z", runId: "raid_thread:1" },
        { at: "2099-12-14T06:20:00Z", runId: "raid_log_link_late:1" },
      ] as const;

      for (const step of scheduleSteps) {
        vi.setSystemTime(Date.parse(step.at));
        yield* Effect.promise(() => runEffect(env, runRaidMaintenance(env, step.at, noopTelemetry)));

        if (step.runId === null) continue;
        const job = yield* Effect.promise(() => runEffect(d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: step.runId }))));

        if (job === null) assert.fail(`Expected seeded raid job ${step.runId}.`);

        if (step.runId === "raid_card:1") {
          yield* expectPromiseCounts(counted, { statements: 0, batches: 0 }, () => runEffect(env, processRaidJob({ ...job, kind: "other" }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
        }

        yield* Effect.promise(() => runEffect(env, processRaidJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
        assert.strictEqual(database.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id)?.["state"], "done", job.id);

        if (step.runId === "raid_card:1") {
          yield* expectPromiseCounts(counted, { statements: 0, batches: 0 }, () => runEffect(env, processRaidJob({ ...job, state: "done" }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
        }
      }

      assert.strictEqual(database.prepare("SELECT discord_thread FROM raids WHERE id = 1").get()?.["discord_thread"], THREAD);
      assert.strictEqual(database.prepare("SELECT result_ref FROM jobs WHERE id = 'raid_log_link_late:1'").get()?.["result_ref"], "wcl:disabled");
    }).pipe(Effect.ensuring(Effect.sync(() => {
      vi.useRealTimers();
      globalThis.fetch = original;
    })));
  });

  suite.effect("preserves plain RangeError on invalid maintenance time and plain Error on D1 failure", () =>
    Effect.gen(function* () {
      const { counted } = yield* TestDatabase;
      const env = makeEnv(counted);

      const rangeError = yield* Effect.tryPromise({
        try: () => runEffect(env, runRaidMaintenance(env, "bad-time", noopTelemetry)),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(rangeError instanceof RangeError);
      assert.strictEqual(Object.getPrototypeOf(rangeError), RangeError.prototype);
      assert.deepStrictEqual(counted.counts(), { statements: 0, batches: 0 });

      const boom = new Error("synthetic raid job d1 failure");

      const failingDb: D1Database = {
        prepare: () => {
          const stmt = {
            bind: () => stmt,
            first: async () => { throw boom; },
            run: async () => { throw boom; },
            all: async () => { throw boom; },
          };

          return stmt;
        },
      };

      const d1Error = yield* Effect.tryPromise({
        try: () => runEffect(makeEnv(failingDb), runRaidMaintenance(makeEnv(failingDb), "2099-12-01T00:00:00Z", noopTelemetry)),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.strictEqual(d1Error, boom);
      assert.strictEqual(Object.getPrototypeOf(d1Error), Error.prototype);
    }));
});
