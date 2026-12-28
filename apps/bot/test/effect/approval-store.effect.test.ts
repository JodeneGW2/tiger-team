import { TestDatabase, TestStoresLayer } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { approvePrepDraft, assertPrepDraftApprovalActive, canDecidePrepDraft, discardPrepDraft, isPrepDraftApprovalActive, readPrepDraft, recoverPrepDraftApprovals, savePrepDraftEdit } from "../../src/prep-draft-approval.ts";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, createRaid, signup } from "../../src/domain/raid-commands.ts";
import { run as runTestEffect } from "../run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-10T12:00:00.000Z";

const LATER = "2026-12-10T12:05:00.000Z";

const START = "2026-12-16T19:00:00.000Z";

const END = "2026-12-16T21:00:00.000Z";

const CUTOFF = "2026-12-16T18:00:00.000Z";

const EXPIRES = "2026-12-15T12:00:00.000Z";

const okFetch: typeof fetch = async () => new Response(JSON.stringify({ id: "m1" }), { status: 200 });

const makeEnv = (db: D1Database) => ({
  DB: db,
  ASSETS: { fetch: okFetch },
  FILES: { get: async () => null },
  JOBS: { send: async () => undefined },
  DISCORD_BOT_TOKEN: "tok",
  DISCORD_APPLICATION_ID: "app1",
  DISCORD_GUILD_ID: "g1",
  DISCORD_PREP_CHANNEL_ID: "c-prep",
  DISCORD_RAID_LEADERSHIP_CHANNEL_ID: "c-lead",
  FORM_SECRET: "secret-at-least-32-chars-synthetic",
  AI: { run: async () => ({ response: "" }) },
  AI_GATEWAY_NAME: "gw",
  AI_REVIEW_MODEL: "m",
});

layer(TestStoresLayer, { buildPerTest: true })("Approval store", suite => {
  suite.effect("runs all 18 U27 paths", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead', 'Lead', 'officer', '[\"raid_lead\"]', ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('raider', 'Raider', 'raider', ?)").run(NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'lead', 'Alpha', 'One', 'Warrior', 'Protection', 'tank', 1)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, 'raider', 'Beta', 'Two', 'Mage', 'Frost', 'ranged', 1)").run();
      database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('tank', 2, 2)").run();
      database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('ranged', 3, 2)").run();

      yield* Effect.promise(async () => {
        const r1 = await runTestEffect(d1, createRaid({ member_id: "lead" }, { title: "Wed Kara", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW }));
        const r2 = await runTestEffect(d1, createRaid({ member_id: "lead" }, { title: "Sun Kara", startsAt: "2026-12-20T19:00:00.000Z", endsAt: "2026-12-20T21:00:00.000Z", instance: "Karazhan", size: 10, isOptional: false, now: NOW }));

        if (r1.kind !== "created" || r2.kind !== "created") assert.fail("Expected created raids.");
        assert.strictEqual(await runTestEffect(d1, signup({ member_id: "raider" }, { raidId: r1.raid.id, characterId: 2, role: "ranged", state: "in", now: NOW, cutoffAt: CUTOFF })), "signed");
        assert.strictEqual(await runTestEffect(d1, signup({ member_id: "raider" }, { raidId: r2.raid.id, characterId: 2, role: "ranged", state: "in", now: NOW, cutoffAt: "2026-12-20T18:00:00.000Z" })), "signed");
        assert.strictEqual((await runTestEffect(d1, buildRosterProposal({ member_id: "lead" }, { proposalId: "p1", raidId: r1.raid.id, localDate: "2026-12-16", now: NOW, expiresAt: EXPIRES }))).kind, "created");
        assert.strictEqual(await runTestEffect(d1, createProposalAction({ member_id: "lead" }, { id: "ac1", proposalId: "p1", actorId: "lead", action: "confirm", payload: "", now: NOW, expiresAt: EXPIRES })), "created");
        assert.strictEqual(await runTestEffect(d1, confirmRosterProposal({ member_id: "lead" }, { proposalId: "p1", actionId: "ac1", now: "2026-12-10T11:00:00.000Z" })), "updated");

        const insertDraft = (id: string, raidId: number, assigned = "[]") => {
          database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, message_id, created_at, updated_at) VALUES (?, ?, 'lead', 'ready', 'Body', '{}', ?, 'm1', ?, ?)").run(id, raidId, assigned, NOW, NOW);
        };

        insertDraft("d1", r1.raid.id, "[\"raider\"]");
        insertDraft("d2", r2.raid.id, "[\"raider\"]");
        insertDraft("d3", r1.raid.id, "[]");
        insertDraft("d4", r2.raid.id, "[]");
        database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, revision, approved_by, approval_revision, approval_attempt, approval_claimed_at, created_at, updated_at) VALUES ('d-stale', ?, 'lead', 'publishing', 'Body', '{}', '[]', 1, 'lead', 1, 1, ?, ?, ?)").run(r1.raid.id, NOW, NOW, NOW);
        database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, revision, approved_by, approval_revision, approval_attempt, approval_claimed_at, created_at, updated_at) VALUES ('d-bad', ?, 'lead', 'publishing', NULL, '{}', '[]', 1, NULL, NULL, 1, ?, ?, ?)").run(r2.raid.id, NOW, NOW, NOW);

        const env = makeEnv(counted);

        assert.strictEqual(await runTestEffect(counted, canDecidePrepDraft("lead")), true);
        assert.strictEqual(await runTestEffect(counted, canDecidePrepDraft("raider")), false);
        const d1Rec = await runTestEffect(counted, readPrepDraft("d1"));
        assert.strictEqual(await runTestEffect(counted, readPrepDraft("missing")), null);

        const edited = (notes: string) => ({ bosses: [{ boss: "Boss One", assignments: [], notes, sources: [] }], removed: [] });

        if (d1Rec === null) assert.fail("Expected d1 draft.");
        assert.strictEqual((await runTestEffect(env, savePrepDraftEdit(env, { draft: d1Rec, actorId: "raider", plan: edited("New"), now: NOW, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }))).kind, "not_allowed");
        assert.deepStrictEqual(await runTestEffect(env, savePrepDraftEdit(env, { draft: d1Rec, actorId: "lead", plan: edited("New"), now: NOW, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) })), { kind: "saved", revision: 2 });

        const d1After = await runTestEffect(d1, readPrepDraft("d1"));

        if (d1After === null) assert.fail("Expected d1 draft after edit.");
        assert.strictEqual((await runTestEffect(env, savePrepDraftEdit(env, { draft: d1Rec, actorId: "lead", plan: edited("Old"), now: NOW, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }))).kind, "stale_revision");

        const d3Rec = await runTestEffect(d1, readPrepDraft("d3"));

        if (d3Rec === null) assert.fail("Expected d3 draft.");
        assert.strictEqual((await runTestEffect(env, discardPrepDraft(env, { draft: d3Rec, actorId: "lead", now: NOW, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }))).kind, "discarded");
        assert.strictEqual((await runTestEffect(env, discardPrepDraft(env, { draft: d3Rec, actorId: "lead", now: NOW, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }))).kind, "closed");
        await runTestEffect(counted, assertPrepDraftApprovalActive({ draftId: "d-stale", raidId: r1.raid.id, revision: 1, attempt: 1, approvedBy: "lead" }));
        assert.strictEqual(await runTestEffect(counted, isPrepDraftApprovalActive({ draftId: "missing", raidId: r1.raid.id, revision: 1, attempt: 1, approvedBy: "lead" })), false);
        assert.strictEqual((await runTestEffect(env, approvePrepDraft(env, { draft: d1After, actorId: "lead", now: NOW, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }, () => Effect.succeed("https://example/1")))).kind, "raid_busy");
        assert.deepStrictEqual(await runTestEffect(env, recoverPrepDraftApprovals(env, NOW, () => Effect.succeed("https://example/1"), withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()))), { scanned: 0, approved: 0, reopened: 0, deferred: 0, skipped: 0 });
        assert.deepStrictEqual(await runTestEffect(env, recoverPrepDraftApprovals(env, LATER, () => Effect.succeed("https://example/r"), withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()))), { scanned: 2, approved: 1, reopened: 1, deferred: 0, skipped: 0 });
        assert.deepStrictEqual(await runTestEffect(env, approvePrepDraft(env, { draft: d1After, actorId: "lead", now: LATER, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }, () => Effect.succeed("https://example/1"))), { kind: "approved", url: "https://example/1", approvedBy: "lead" });

        const d2Rec = await runTestEffect(d1, readPrepDraft("d2"));

        if (d2Rec === null) assert.fail("Expected d2 draft.");
        assert.deepStrictEqual(await runTestEffect(env, approvePrepDraft(env, { draft: d2Rec, actorId: "lead", now: LATER, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }, () => Effect.succeed("https://example/2"))), { kind: "approved", url: "https://example/2", approvedBy: "lead" });

        const d4Rec = await runTestEffect(d1, readPrepDraft("d4"));

        if (d4Rec === null) assert.fail("Expected d4 draft.");
        assert.strictEqual((await runTestEffect(env, approvePrepDraft(env, { draft: d4Rec, actorId: "raider", now: LATER, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }, () => Effect.succeed("https://example/2")))).kind, "not_allowed");
        assert.strictEqual((await runTestEffect(env, approvePrepDraft(env, { draft: d4Rec, actorId: "lead", now: LATER, transport: withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()) }, () => Effect.succeed(null)))).kind, "failed");
      });
    }));

  suite.effect("preserves plain RangeError on invalid timestamps without querying D1 and plain Error on D1 failure", () =>
    Effect.gen(function* () {
      const { counted } = yield* TestDatabase;
      const env = makeEnv(counted);

      const rangeError = yield* Effect.tryPromise({
        try: () => runTestEffect(env, recoverPrepDraftApprovals(env, "not-a-date", () => Effect.succeed("https://example/1"), withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()))),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(rangeError instanceof RangeError);
      assert.strictEqual(Object.getPrototypeOf(rangeError), RangeError.prototype);
      assert.deepStrictEqual(counted.counts(), { statements: 0, batches: 0 });

      const boom = new Error("synthetic d1 failure");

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
        try: () => runTestEffect(failingDb, canDecidePrepDraft("lead")),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.strictEqual(d1Error, boom);
      assert.strictEqual(Object.getPrototypeOf(d1Error), Error.prototype);
    }));
});
