import { TestDatabase, TestStoresLayer } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { type CountingD1, type D1Counts } from "../../../../packages/core/test/data-test-adapter.ts";
import { reportBoard } from "../../src/discord-roster-cards.ts";
import { raidCheckReport } from "../../src/raid-check.ts";
import { mainCharacter, ownCharacter, publishDueLegacyRosters, rosterProposalCard, runRaidCommandMaintenance } from "../../src/raid-commands.ts";
import { pendingProposal } from "../../src/raid-proposal-edit.ts";
import { guardProposalReply } from "../../src/raid-proposal-reply.ts";
import { readSignupChanges, recordWithdrawal } from "../../src/raid-signup-evidence.ts";
import { rosterReminderCurrent, runRosterReminders } from "../../src/roster-reminders.ts";
import { queueChannelMessage as queueChannelMessageEffect, queueDirectMessage } from "../../src/raid-post-queue.ts";
import { recordCalendarReceipt, syncCard } from "../../src/roster-sync.ts";
import { runSignupReminders } from "../../src/signup-reminders.ts";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, createRaid, signup } from "../../src/domain/raid-commands.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { RaidCommandStore, RaidCommandStoreError } from "../../src/stores/raid-command-store.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect } from "../run-effect.ts";

const NOW = "2026-12-10T12:00:00.000Z";

const START = "2026-12-16T19:00:00.000Z";

const END = "2026-12-16T21:00:00.000Z";

const CUTOFF = "2026-12-16T18:00:00.000Z";

const EXPIRES = "2026-12-15T12:00:00.000Z";

const LOCAL_DATE = "2026-12-16";

const expectPromiseCounts = <A>(counted: CountingD1, expected: D1Counts, run: () => Promise<A>): Effect.Effect<A> =>
  Effect.promise(async () => {
    const { value, counts } = await counted.measure(run);
    assert.deepStrictEqual(counts, expected);

    return value;
  });

layer(TestStoresLayer, { buildPerTest: true })("Raid caller stores", suite => {
  suite.effect("runs all 22 U24 paths", () =>
    Effect.gen(function* () {
      const { database, d1, counted } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('off', 'Officer', 'officer', '[\"raid_lead\"]', ?)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at, signup_reminders) VALUES ('m1', 'One', 'raider', ?, 1)").run(NOW);
      database.prepare("INSERT INTO members (id, display_name, rank, joined_at, signup_reminders) VALUES ('m2', 'Two', 'raider', ?, 1)").run(NOW);
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'off', 'Off', 'Tank', 'Warrior', 'Protection', 'tank', 1)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, 'm1', 'Alpha', 'One', 'Warrior', 'Protection', 'tank', 1)").run();
      database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, 'm2', 'Beta', 'Two', 'Mage', 'Frost', 'ranged', 1)").run();
      database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('tank', 2, 2)").run();
      database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('ranged', 3, 2)").run();

      const created = yield* Effect.promise(() => runTestEffect(d1, createRaid({ member_id: "off" }, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW })));

      if (created.kind !== "created") assert.fail("Expected created raid.");
      const raid = created.raid;
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(d1, signup({ member_id: "m1" }, { raidId: raid.id, characterId: 2, role: "tank", state: "in", now: NOW, cutoffAt: CUTOFF }))), "signed");
      const built = yield* Effect.promise(() => runTestEffect(d1, buildRosterProposal({ member_id: "off" }, { proposalId: "p1", raidId: raid.id, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES })));

      if (built.kind !== "created") assert.fail("Expected created proposal.");
      const prop = built.proposal;

      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, pendingProposal(raid, NOW))))?.id, prop.id);
      assert.strictEqual((yield* reportBoard(prop, { title: "Wed", day: LOCAL_DATE, size: 10, optional: false })).players[0]?.id, 2);
      assert.strictEqual(yield* Effect.promise(() => runTestEffect({ DB: counted }, guardProposalReply({ requester: "off", requestId: "req-1", now: NOW }, raid.id))), null);
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, ownCharacter("m1", "Alpha One"))))?.id, 2);
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, ownCharacter("m1", "2"))))?.id, 2);
      assert.strictEqual((yield* Effect.promise(() => runTestEffect(counted, mainCharacter("m1"))))?.id, 2);

      assert.strictEqual(yield* Effect.promise(() => runTestEffect(d1, createProposalAction({ member_id: "off" }, { id: "ac1", proposalId: "p1", actorId: "off", action: "confirm", payload: "", now: NOW, expiresAt: EXPIRES }))), "created");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(d1, confirmRosterProposal({ member_id: "off" }, { proposalId: "p1", actionId: "ac1", now: "2026-12-10T12:05:00.000Z" }))), "updated");
      const confirmedProp = { ...prop, status: "confirmed" as const, confirmed_at: "2026-12-10T12:05:00.000Z" };

      assert.strictEqual((yield* reportBoard(confirmedProp, { title: "Wed", day: LOCAL_DATE, size: 10, optional: false })).players[0]?.id, 2);
      yield* recordCalendarReceipt("off", [{ id: "ev1", options: [{ confirmed_count: 1, confirmed_rows: [{ character: "Alpha One", group: 1 }] }] }], NOW);
      yield* recordCalendarReceipt("off", [], NOW);
      assert.strictEqual((yield* syncCard(confirmedProp, "off", "Wed")).title, "Addon sync · Wed");

      database.prepare("UPDATE signups SET state = 'out', updated_at = ? WHERE raid_id = ? AND member_id = 'm2'").run(NOW, raid.id);
      yield* recordWithdrawal(raid.id, "m2", NOW, "command");
      assert.strictEqual((yield* readSignupChanges(raid.id, LOCAL_DATE)).changes[0]?.name, "Beta Two");
      assert.deepStrictEqual(yield* readSignupChanges(99999, LOCAL_DATE), { changes: [], truncated: false });

      const startMs = Date.parse(START);
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, rosterReminderCurrent(`roster-reminder:${raid.id}:${startMs}:${startMs}`, NOW))), false);
      assert.strictEqual(yield* expectPromiseCounts(counted, { statements: 0, batches: 0 }, () => runTestEffect(counted, rosterReminderCurrent(`roster-reminder:${raid.id}:${startMs}:${Date.parse(NOW)}`, NOW))), false);

      const sent: string[] = [];
      const env = { DB: counted, JOBS: { send: async (m: { readonly id: string }) => { sent.push(m.id); } }, DISCORD_BOT_TOKEN: "tok", DISCORD_GUILD_ID: "g1", DISCORD_OFFICERS_CHANNEL_ID: "c-off", DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: "r-off" }), FORM_SECRET: "secret-at-least-32-chars-synthetic" };

      yield* expectPromiseCounts(counted, { statements: 0, batches: 0 }, () => runTestEffect(env, runRosterReminders(env, NOW, queueChannelMessageEffect)));
      yield* Effect.promise(() => runTestEffect(env, queueDirectMessage(env, { jobId: "dm-retry:1", userId: "m1", fallbackChannelId: null, undelivered: "retry" }, { content: "hi" }, NOW)));
      yield* Effect.promise(() => runTestEffect(env, publishDueLegacyRosters(env, NOW)));
      yield* Effect.promise(() => runTestEffect(env, runRaidCommandMaintenance(env, NOW)));
      assert.match(yield* Effect.promise(() => runTestEffect(counted, raidCheckReport("off", String(raid.id), NOW))), /Wednesday Karazhan/u);
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(counted, raidCheckReport("m1", String(raid.id), NOW))), "Only an Officer or the GM can check a raid.");
      assert.strictEqual(yield* Effect.promise(() => runTestEffect(env, runSignupReminders(env, NOW, withDiscordGlobalLimit(async () => new Response("{}"), createDiscordGlobalLimit())))), 0);
      assert.deepStrictEqual(sent, ["dm-retry:1", "dm-retry:1"]);
    }));

  suite.effect("preserves plain Error when readRosterRevision receives null row", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;

      database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('off', 'Officer', 'officer', ?)").run(NOW);
      const created = yield* Effect.promise(() => runTestEffect(d1, createRaid({ member_id: "off" }, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW })));

      if (created.kind !== "created") assert.fail("Expected created raid.");
      const built = yield* Effect.promise(() => runTestEffect(d1, buildRosterProposal({ member_id: "off" }, { proposalId: "p1", raidId: created.raid.id, localDate: LOCAL_DATE, now: NOW, expiresAt: EXPIRES })));

      if (built.kind !== "created") assert.fail("Expected created proposal.");

      const nullFirstDb: D1Database = {
        prepare: sql => {
          const inner = d1.prepare(sql);

          if (!sql.includes("COUNT(*) AS n")) return inner;

          return {
            bind: (...values) => {
              const bound = inner.bind(...values);

              return { ...bound, first: async () => null };
            },
            run: () => inner.run(),
            first: async () => null,
            all: () => inner.all(),
          };
        },
      };

      const directExit = yield* Effect.exit(
        Effect.flatMap(RaidCommandStore, store => store.readRosterRevision("p1")).pipe(Effect.provide(RaidCommandStore.layer(nullFirstDb))),
      );

      assert.strictEqual(Exit.isFailure(directExit), true);

      if (Exit.isFailure(directExit)) {
        const found = Cause.findErrorOption(directExit.cause);
        assert.strictEqual(Option.isSome(found), true);

        if (Option.isSome(found)) {
          assert.ok(found.value instanceof D1Failed);
          assert.ok(found.value.cause instanceof RaidCommandStoreError);
        }
      }

      const boundaryError = yield* Effect.tryPromise({
        try: () => runTestEffect(nullFirstDb, rosterProposalCard(built.proposal, created.raid, "off", NOW, "secret-at-least-32-chars-synthetic", 0)),
        catch: error => error,
      }).pipe(Effect.flip);

      assert.ok(boundaryError instanceof Error);
      assert.strictEqual(Object.getPrototypeOf(boundaryError), Error.prototype);
      assert.strictEqual(boundaryError.message, "Could not read the roster revision.");
    }));
});
