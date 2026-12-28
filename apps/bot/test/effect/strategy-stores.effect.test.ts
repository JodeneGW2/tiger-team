import { TestDatabase, TestStoresLayer } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { type CountingD1, type D1Counts } from "../../../../packages/core/test/data-test-adapter.ts";
import { buildStrategyReply } from "../../src/addon-strategies.ts";
import { raidContext } from "../../src/boss-strategy-commands.ts";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, createRaid } from "../../src/domain/raid-commands.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { STRATEGY_EDIT_CLAIM_SECONDS, STRATEGY_EDIT_RETRY_HOURS, StrategyStore, StrategyStoreError } from "../../src/stores/strategy-store.ts";
import { readRosterNames } from "../../src/strategy-names.ts";
import { readStrategyRoster } from "../../src/strategy-roster.ts";
import { run as runTestEffect } from "../run-effect.ts";

const NOW = "2026-12-10T12:00:00.000Z";

const START = "2026-12-16T19:00:00.000Z";

const END = "2026-12-16T21:00:00.000Z";

const EXPIRES = "2026-12-15T12:00:00.000Z";

const STRATEGY = {
  v: 1 as const,
  boss: "Attumen",
  phases: [{ name: "P1", lines: ["Stack"] }],
  cooldowns: [],
  pull_check: { buffs: [], consumables: [], resistances: [] },
};

const expectPromiseCounts = <A>(counted: CountingD1, expected: D1Counts, run: () => Promise<A>): Effect.Effect<A> =>
  Effect.promise(async () => {
    const { value, counts } = await counted.measure(run);
    assert.deepStrictEqual(counts, expected);

    return value;
  });

layer(TestStoresLayer, { buildPerTest: true })("Strategy stores", suite => {
  suite.effect("runs all 26 U25 paths", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'Lead', 'officer', '[\"raid_lead\"]', ?)").run(NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'lead', 'Alpha', 'One', 'Warrior', 'Protection', 'tank', 1)").run();
      database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('tank', 2, 2)").run();

      const created = yield* Effect.promise(() => runTestEffect(d1, createRaid({ member_id: "lead" }, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW })));

      if (created.kind !== "created") assert.fail("Expected created raid.");
      const raidId = created.raid.id;

      assert.strictEqual((yield* Effect.promise(() => runTestEffect(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "p1", raidId, localDate: "2026-12-16", now: NOW, expiresAt: EXPIRES })))).kind, "created");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(d1, createProposalAction({ member_id: "lead" }, { id: "ac1", proposalId: "p1", actorId: "lead", action: "confirm", payload: "", now: NOW, expiresAt: EXPIRES }))), "created");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(d1, confirmRosterProposal({ member_id: "lead" }, { proposalId: "p1", actionId: "ac1", now: "2026-12-10T12:05:00.000Z" }))), "updated");

      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.readSetup()))), null);
      yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: "123456789012345678" }, "lead", NOW))));
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.readSetup()))))?.forum_id, "123456789012345678");

      const draft = yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: STRATEGY, threadId: "t1", draftedBy: "lead", now: NOW, roster: { raidId, proposalId: "p1", ref: "abc" } }))));
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: STRATEGY, threadId: "t1", draftedBy: "lead", now: NOW }))))).id, draft.id);
      yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.setMessage(draft.id, "msg1"))));
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.updateDraft(draft.id, STRATEGY, STRATEGY)))), true);
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.readBossStrategy(draft.id)))))?.message_id, "msg1");
      assert.match((yield* Effect.promise(() => runTestEffect(counted, raidContext({ ...draft, raid_id: raidId })))) ?? "", /Wednesday Karazhan/u);
      assert.strictEqual(yield* expectPromiseCounts(counted, { statements: 0, batches: 0 }, () => runTestEffect(counted, raidContext({ ...draft, raid_id: null }))), undefined);
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, "lead", NOW, STRATEGY)))), "done");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, "lead", NOW, STRATEGY)))), "already_live");
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.listLive()))))[0]?.id, draft.id);
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.readLive(draft.boss_key)))))?.status, "live");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.findNewer(draft.boss_key, draft.id, "lead")))), null);

      const second = yield* Effect.promise(() => runTestEffect(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: STRATEGY, threadId: "t2", draftedBy: "lead", now: NOW }))));
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.discard(second.id, "lead", NOW, second.strategy)))), "done");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.discard(second.id, "lead", NOW, second.strategy)))), "closed");

      const since = new Date(Date.parse(NOW) - STRATEGY_EDIT_RETRY_HOURS * 3_600_000).toISOString();
      const expired = new Date(Date.parse(NOW) - STRATEGY_EDIT_CLAIM_SECONDS * 1_000).toISOString();
      assert.deepStrictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.listPendingEdits("dev1", since, 5)))), []);
      database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'lead', 'hash1', 'main', ?)").run(NOW);
      database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev1', 'dev1', 'inst1', 1, 'strategy_edit', 1000, ?, 1, ?)").run(JSON.stringify({ kind: "strategy_edit", night: "wednesday", boss_key: "attumen", strategy_id: draft.id, text: "## P1\n- Move" }), NOW);
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.listPendingEdits("dev1", since, 5)))))[0]?.eventId, "ev1");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.claimEdit("ev1", NOW, expired)))), true);
      yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.releaseEdit("ev1"))));
      yield* Effect.promise(() => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.recordEditOutcome("ev1", { outcome: "refused", reason: "bad" }, NOW))));

      counted.reset();
      assert.strictEqual((yield* readRosterNames())[0]?.first, "Alpha");
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, readStrategyRoster(raidId)))).outcome, "confirmed");
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, readStrategyRoster(99999)))).outcome, "no_raid");
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, buildStrategyReply()))).schema, 1);
    }));

  suite.effect("rolls back prior live strategy replacement when the second batch statement aborts", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;

      const first = yield* Effect.promise(() => runTestEffect(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: STRATEGY, threadId: "t1", draftedBy: "lead", now: NOW }))));
      yield* Effect.promise(() => runTestEffect(d1, Effect.flatMap(StrategyStore, store => store.confirm(first.id, "lead", NOW, STRATEGY))));
      const second = yield* Effect.promise(() => runTestEffect(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: STRATEGY, threadId: "t2", draftedBy: "lead", now: NOW }))));

      database.exec("CREATE TRIGGER abort_confirm_live BEFORE UPDATE ON boss_strategies WHEN NEW.status = 'live' BEGIN SELECT RAISE(ABORT, 'inject_confirm_abort'); END;");

      counted.reset();

      const failure = yield* Effect.tryPromise({
        try: () => runTestEffect(counted, Effect.flatMap(StrategyStore, store => store.confirm(second.id, "lead", NOW, STRATEGY))),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(failure instanceof Error);
      assert.strictEqual(counted.counts().batches, 1);

      const firstRow = yield* Effect.promise(() => runTestEffect(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(first.id))));
      const secondRow = yield* Effect.promise(() => runTestEffect(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(second.id))));
      assert.strictEqual(firstRow?.status, "live");
      assert.strictEqual(secondRow?.status, "draft");
    }));

  suite.effect("preserves plain Error when batch is missing or stored strategy is invalid", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const noBatchDb: D1Database = { prepare: sql => d1.prepare(sql) };

      const directExit = yield* Effect.exit(
        Effect.flatMap(StrategyStore, store => store.confirm(1, "lead", NOW, STRATEGY)).pipe(Effect.provide(StrategyStore.layer(noBatchDb))),
      );

      assert.strictEqual(Exit.isFailure(directExit), true);

      if (Exit.isFailure(directExit)) {
        const found = Cause.findErrorOption(directExit.cause);
        assert.strictEqual(Option.isSome(found), true);

        if (Option.isSome(found)) {
          assert.ok(found.value instanceof D1Failed);
          assert.ok(found.value.cause instanceof StrategyStoreError);
        }
      }

      const missingBatchError = yield* Effect.tryPromise({
        try: () => runTestEffect(noBatchDb, Effect.flatMap(StrategyStore, store => store.confirm(1, "lead", NOW, STRATEGY))),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(missingBatchError instanceof StrategyStoreError);
      assert.strictEqual(missingBatchError.reason, "The database cannot run a batch.");

      database.prepare("INSERT INTO boss_strategies (id, night, boss, boss_key, status, content, thread_id, drafted_by, created_at) VALUES (99, 'wednesday', 'Attumen', 'attumen', 'draft', ?, 't9', 'lead', ?)").run("{\"v\":99}", NOW);

      const invalidError = yield* Effect.tryPromise({
        try: () => runTestEffect(d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(99))),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(invalidError instanceof StrategyStoreError);
      assert.ok(invalidError.reason.startsWith("Boss strategy 99 is not valid:"));
    }));
});
