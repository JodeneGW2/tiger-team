import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "@tiger/core/discord";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { readRosterSummary } from "../src/agent-guild-facts.ts";
import { renderRun, renderRunDm } from "../src/bounty-messages.ts";
import { commandComponentSchema, normalizeCommandComponent } from "../src/command-dispatch.ts";
import { handleCraftCommand } from "../src/craft-commands.ts";
import { recordAdminOwner } from "../src/discord-admin-snapshots.ts";
import { prepareAnswerControl, decodeAnswer, discordAnswer } from "../src/discord-answer.ts";
import { openTrialReview } from "../src/domain/review-commands.ts";
import { decodeEventInput, roleOptions, type GuildEvent } from "../src/events-domain.ts";
import { moveOptionalRaidCards, syncRaidRecord } from "../src/events-raid-record.ts";
import { awayNames, omittedMembers, rosterSeats } from "../src/events-roster.ts";
import { drainPendingSignupObligations, projectSignupCharacter, projectSignupWithdrawal } from "../src/events-signup-projection.ts";
import type { EventNamespace } from "../src/events-object.ts";
import { FencedWrite, beginSending, completeEntry, fencedTransport, prepareEntry, readEntry, writerHolds } from "../src/operation-journal.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { professionSurveyLines } from "../src/profession-survey.ts";
import { createWebSearch, readWebSource } from "../src/web-research.ts";
import { run, runPrepared } from "./run-effect.ts";

const NOW = "2026-11-01T18:00:00.000Z";

const FUTURE = "2026-11-10T02:00:00.000Z";

const M1 = "400000000000000001";

const M2 = "400000000000000002";

const CH = "500000000000000001";

const EV = "evt-c14-1";

function makeRaidEvent(attendees: GuildEvent["attendees"] = []): GuildEvent {
  return {
    ...decodeEventInput({
      kind: "raid",
      title: "MC",
      description: "Syn",
      startsAt: FUTURE,
      endsAt: "2026-11-10T05:00:00.000Z",
      timeZone: "America/Chicago",
      channelId: CH,
      status: "published",
      capacity: 10,
      options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
      reminderMinutes: [30],
    }),
    id: EV,
    status: "published",
    creatorId: M1,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    attendees,
  };
}

function seedAdmin(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare("INSERT INTO bot_requests (message_id, channel_id, requester_id, requester_tag, request_text, created_at, request_day) VALUES (?, ?, ?, ?, ?, ?, ?)").run("m1", CH, M2, "mod#0", "hi", NOW, "2026-11-01");
  database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?)").run("m1", M2, CH, "{}", NOW, FUTURE, "applying");
  database.prepare("INSERT OR REPLACE INTO discord_admin_lock (id, token, lease_until) VALUES (1, ?, ?)").run("tok", Date.now() + 60_000);
}

const decodeRaidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }));

test("C1-4 main paths run", async t => {
  const check = async (
    label: string,
    body: (database: ReturnType<typeof openMigratedDatabase>["database"], d1: ReturnType<typeof openMigratedDatabase>["d1"], counted: ReturnType<typeof countD1>) => Promise<void>,
  ) => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    const counted = countD1(d1);
    await counted.measure(() => body(database, d1, counted));
  };

  await check("syncRaidRecord (2 attendees)", async (database, _d1, counted) => {
    database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?)").run(M1, "One", "raider", NOW);
    database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?)").run(M2, "Two", "raider", NOW);
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, ?, ?, ?, ?, ?, 1)").run(M1, "Alden", "Vane", "warrior", "Protection", "tank");
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, ?, ?, ?, ?, ?, ?, 1)").run(M2, "Bram", "Vane", "paladin", "Protection", "tank");

    const ev = makeRaidEvent([
      { memberId: M1, displayName: "One", optionId: "tank", seat: "main", status: "confirmed", joinedAt: NOW, sequence: 1 },
      { memberId: M2, displayName: "Two", optionId: "tank", seat: "main", status: "confirmed", joinedAt: NOW, sequence: 2 },
    ]);

    assert.equal(await run(counted, syncRaidRecord(ev, NOW)), true);
  });

  await check("rosterSeats (confirmed)", async (database, d1, counted) => {
    database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?)").run(M1, "One", "raider", NOW);
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, ?, ?, ?, ?, ?, 1)").run(M1, "Alden", "Vane", "warrior", "Protection", "tank");
    await run(d1, syncRaidRecord(makeRaidEvent(), NOW));
    const raidId = decodeRaidId(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EV)).id;
    database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, status, created_by, created_at, expires_at, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("p1", raidId, "confirmed", M1, NOW, FUTURE, NOW);
    database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, seat_kind, role, seat_order, expected_state, expected_updated_at) VALUES (?, ?, ?, 1, ?, ?, 1, ?, ?)").run("p1", raidId, M1, "main", "tank", "in", NOW);
    const seats = await run(counted, rosterSeats(EV, FUTURE, [{ memberId: M1, joinedAt: NOW, explicit: true }]));
    assert.equal(seats instanceof Map, true);
  });

  await check("awayNames", async (_database, _d1, counted) => {
    assert.deepEqual(await run(counted, awayNames(EV, [M1])), []);
  });

  await check("omittedMembers", async (_database, _d1, counted) => {
    assert.equal((await run(counted, omittedMembers(EV))).size, 0);
  });

  await check("drainPendingSignupObligations (1)", async (_database, d1, counted) => {
    await run(d1, syncRaidRecord(makeRaidEvent(), NOW));
    const obs = [{ decisionSeq: 1, eventId: EV, memberId: M1, joinedAt: NOW, decidedAt: "2026-11-02T19:00:00.000Z", hadPlace: true, source: "website" as const, eventVersion: 1, eventOptional: false }];

    const drained = await run(counted, drainPendingSignupObligations({
      listPendingSignupObligations: () => obs.slice(),
      memberDecisionSeq: () => null,
      dischargeSignupObligation: () => {
        obs.length = 0;

        return "released";
      },
    }));

    assert.equal(drained, 1);
  });

  await check("projectSignupCharacter (sequenced)", async (_database, _d1, counted) => {
    assert.deepEqual(await run(counted, projectSignupCharacter({
      eventId: EV, raidId: 1, memberId: M1, characterId: 1, optionId: "tank", status: "confirmed", version: 1, decisionSeq: 1, now: NOW, seenConfirmedProposals: [],
    })), { updated: false });
  });

  await check("readRosterSummary", async (_database, _d1, counted) => {
    assert.equal((await run(counted, readRosterSummary())).activeRaidRosterCount, 0);
  });

  await check("professionSurveyLines", async (_database, _d1, counted) => {
    assert.ok((await run(counted, professionSurveyLines())).length > 0);
  });

  await check("renderRun (missing)", async (_database, _d1, counted) => {
    assert.equal(await run(counted, renderRun({ FORM_SECRET: "sec" }, "missing")), null);
  });

  await check("renderRunDm (missing)", async (_database, _d1, counted) => {
    assert.equal(await run(counted, renderRunDm({ FORM_SECRET: "sec" }, "missing", M1, "Lead")), null);
  });

  await check("createWebSearch (fresh)", async (_database, _d1, counted) => {
    const search = createWebSearch({
      WEB_SEARCH_GATEWAY_NAME: "gw",
      AI: { async websearch() { return Response.json({ items: [] }); } },
    });

    assert.ok(search !== null);
    assert.deepEqual(await run(counted, search({ requestId: "r1", requesterId: M1, question: "How does gear work?", now: NOW, timeoutMs: 1_000 }, "forever")), { items: [] });
  });

  await check("readWebSource (valid handle)", async (_database, _d1, counted) => {
    assert.equal(await run(counted, readWebSource("r1", "web1-1")), null);
  });

  await check("operation-journal lifecycle", async (database, _d1, counted) => {
    seedAdmin(database);
    const key = { message: "m1", step: 0, action: 0 };
    const writer = { token: "tok" };

    await run(counted, Effect.gen(function*() {
      assert.equal(yield* writerHolds(writer), true);
      assert.equal(yield* readEntry(key), null);
      yield* prepareEntry(key, { snapshot: "{}", writer, now: NOW });
      yield* beginSending(key, { writer, now: NOW });
      yield* completeEntry(key, { snapshot: "{}", fence: "tok", now: NOW });
    }));
  });

  await check("fencedTransport (two sends and lost lock)", async (database, _d1, counted) => {
    seedAdmin(database);
    let sends = 0;

    const inner = withDiscordGlobalLimit(async () => {
      sends += 1;

      return new Response("ok");
    }, createDiscordGlobalLimit());

    await run(counted, Effect.gen(function*() {
      const transport = fencedTransport({ token: "tok" }, inner);

      yield* Effect.orDie(discordFetchWithRetry(transport, "https://discord.com/api/v10/channels/1", { method: "PATCH" }));
      yield* Effect.orDie(discordFetchWithRetry(transport, "https://discord.com/api/v10/channels/1", { method: "PATCH" }));
      database.prepare("UPDATE discord_admin_lock SET token = 'other' WHERE id = 1").run();

      const failed = yield* discordFetchWithRetry(transport, "https://discord.com/api/v10/channels/1", { method: "PATCH" }).pipe(
        Effect.flatMap(() => Effect.sync((): never => assert.fail("expected FencedWrite"))),
        Effect.mapError(cause => new D1Failed({ operation: "test.fencedTransport", cause: cause })),
        Effect.catch(Effect.succeed),
      );

      assert.ok(failed.cause instanceof FencedWrite);
    }));

    assert.equal(sends, 2);
  });

  await check("recordAdminOwner (member_create)", async (database, _d1, counted) => {
    seedAdmin(database);
    await run(counted, recordAdminOwner({ message: "m1", index: 0, officer: M2, now: NOW, writer: { token: "tok" } }, { kind: "member_create", before: null, member: { id: M1, name: "One" } }));
  });

  await check("handleCraftCommand (invalid)", async (_database, _d1, counted) => {
    const program = handleCraftCommand({ id: "i1", actorId: M1, token: "t", channelId: CH, name: "craft", path: ["craft", "order"], values: new Map(), users: {} }, NOW);
    assert.equal(Exit.isExit(program) && Exit.isSuccess(program), true);
    assert.ok((await run(counted, program)) !== null);
  });

  await check("handleCraftCommand (not_a_member)", async (_database, _d1, counted) => {
    const response = await run(counted, handleCraftCommand({
      id: "100000000000000099", actorId: M1, token: "t", channelId: CH, name: "craft", path: ["craft", "order"],
      values: new Map<string, string | number | boolean>([["recipe", "Flask"], ["materials", "have"], ["quantity", 1]]), users: {},
    }, NOW));

    assert.ok(response !== null);
    assert.match(await response.text(), /Only active guild members/u);
  });

  await check("answerControl (details)", async (_database, _d1, counted) => {
    const { text, plan } = decodeAnswer(JSON.stringify({ fallback: "Bring food.", discord: { title: "Plan", blocks: [{ type: "Details", props: { title: "Supplies", text: "Bring food." } }, { type: "Section", props: { title: "Meet", text: "Gate." } }] } }));
    const card = await discordAnswer(text, "sec", plan ?? null);
    const button = card?.components[0]?.components[0];
    assert.ok(card && button && "custom_id" in button);
    const input = normalizeCommandComponent(Schema.decodeUnknownSync(commandComponentSchema)({ id: M1, type: 3, application_id: M1, channel_id: CH, user: { id: M1, username: "t" }, token: "t", data: { custom_id: button.custom_id, values: [] }, message: { ...card, id: M1, author: { id: M1 } } }));
    assert.ok(input !== null);
    await runPrepared(counted, prepareAnswerControl(input, M1, "sec"));
  });

  await check("openTrialReview (empty target)", async (_database, _d1, counted) => {
    const program = openTrialReview({ member_id: M1 }, { targetId: "", now: NOW });
    assert.equal(Exit.isExit(program) && Exit.isSuccess(program), true);
    assert.deepEqual(await run(counted, program), { outcome: "not_trial" });
  });
});

test("C1-4 converted catch paths preserve fallback and rethrow behavior", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const failingAway = {
    prepare(sql: string) {
      const statement = d1.prepare(sql);

      return {
        ...statement,
        bind(...values: Parameters<typeof statement.bind>) {
          const bound = statement.bind(...values);

          return {
            ...bound,
            async all() { throw new Error("synthetic away failure"); },
          };
        },
      };
    },
  };

  assert.equal(await run(failingAway, awayNames(EV, [M1])), null);

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?)").run(M1, "One", "raider", NOW);
  await run(d1, syncRaidRecord(makeRaidEvent(), NOW));
  database.exec("DROP TABLE raid_withdrawals");

  const missingTable = await run(d1, projectSignupWithdrawal(
    { decisionSeq: 1, eventId: EV, memberId: M1, joinedAt: NOW, decidedAt: "2026-11-02T19:00:00.000Z", hadPlace: true, source: "website", eventVersion: 1, eventOptional: false },
    { superseded: false },
  ));

  assert.deepEqual(missingTable, { released: true });

  const failingEvidence = {
    prepare(sql: string) {
      if (!sql.includes("raid_withdrawals")) return d1.prepare(sql);
      const dummy = d1.prepare("SELECT 1");

      return {
        ...dummy,
        bind() {
          const bound = dummy.bind();

          return {
            ...bound,
            async first() { throw new Error("synthetic evidence boom"); },
            async run() { throw new Error("synthetic evidence boom"); },
          };
        },
      };
    },
  };

  await assert.rejects(
    run(failingEvidence, projectSignupWithdrawal(
      { decisionSeq: 1, eventId: EV, memberId: M1, joinedAt: NOW, decidedAt: "2026-11-02T19:00:00.000Z", hadPlace: true, source: "website", eventVersion: 1, eventOptional: false },
      { superseded: false },
    )),
    /synthetic evidence boom/u,
  );

  const objects: EventNamespace = {
    getByName() {
      const unused = async (): Promise<never> => { throw new Error("unexpected stub call"); };

      return {
        create: unused,
        read: unused,
        signup: unused,
        edit: unused,
        transition: unused,
        wake: unused,
        async moveCard() { throw new Error("synthetic move failure"); },
      };
    },
  };

  await run(d1, moveOptionalRaidCards(objects, CH, "500000000000000002", NOW));
});
