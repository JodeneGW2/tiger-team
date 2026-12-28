import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ReplyStore } from "../../src/stores/reply-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const REQUEST = "900000000000000030";

const MEMBER = "400000000000000001";

const OTHER = "400000000000000002";

const CHANNEL = "300000000000000001";

const OTHER_CHANNEL = "300000000000000002";

const REPLY = "700000000000000030";

const TestReplyStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => ReplyStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestReplyStoreLayer, { buildPerTest: true })("ReplyStore", suite => {
  suite.effect("reads answer cards scoped by reply, channel, and requester and excludes cancelled rows", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ReplyStore;

      database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, answer_card)
        VALUES (?, ?, 'Member', ?, 'prices', ?, '2026-10-18', 'gated', 'answer', ?, '{"ok":true}')`)
        .run(REQUEST, MEMBER, CHANNEL, NOW, REPLY);

      const byReply = yield* store.readAnswerCardByReply(REPLY, CHANNEL);

      assert.strictEqual(byReply, '{"ok":true}');
      assert.strictEqual(yield* store.readAnswerCardByReply(REPLY, OTHER_CHANNEL), null);

      const byMember = yield* store.readMemberAnswerCard(REQUEST, MEMBER);

      assert.strictEqual(byMember, '{"ok":true}');
      assert.strictEqual(yield* store.readMemberAnswerCard(REQUEST, OTHER), null);

      const byChannel = yield* store.readChannelAnswerCard(REQUEST, CHANNEL);

      assert.deepStrictEqual(byChannel, { reply_id: REPLY, answer_card: '{"ok":true}' });
      assert.strictEqual(yield* store.readChannelAnswerCard(REQUEST, OTHER_CHANNEL), null);

      database.prepare("UPDATE bot_requests SET state = 'cancelled' WHERE message_id = ?").run(REQUEST);
      assert.strictEqual(yield* store.readAnswerCardByReply(REPLY, CHANNEL), null);
      assert.strictEqual(yield* store.readMemberAnswerCard(REQUEST, MEMBER), null);
      assert.strictEqual(yield* store.readChannelAnswerCard(REQUEST, CHANNEL), null);
    }));

  suite.effect("lists report traces in newest-first order with limit and source filtering", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* ReplyStore;

      const insert = database.prepare(`INSERT INTO planner_tool_traces (request_id, round, call_id, tool, arguments, result, created_at)
        VALUES (?, ?, ?, ?, '{}', ?, ?)`);

      insert.run(REQUEST, 1, "c1", "ah_price", '{"v":1}', "2026-10-18T12:00:00.000Z");
      insert.run(REQUEST, 2, "c2", "ah_price", '{"v":2}', "2026-10-18T12:01:00.000Z");
      insert.run(REQUEST, 3, "c3", "craft_cost", '{"v":3}', "2026-10-18T12:02:00.000Z");
      insert.run(REQUEST, 4, "c4", "other_tool", '{"v":4}', "2026-10-18T12:03:00.000Z");

      const single = yield* store.listReportTraces(REQUEST, "ah_price", 10);

      assert.deepStrictEqual(single, [{ result: '{"v":2}' }, { result: '{"v":1}' }]);

      const grouped = yield* store.listRequestReportTraces(REQUEST, ["ah_price", "craft_cost"], 2);

      assert.deepStrictEqual(grouped, [
        { tool: "craft_cost", result: '{"v":3}' },
        { tool: "ah_price", result: '{"v":2}' },
      ]);

      assert.deepStrictEqual(yield* store.listRequestReportTraces("900000000000000099", ["ah_price"], 5), []);

      insert.run(REQUEST, 5, "c5", "raid_log_summary", "{not-json", "2026-10-18T12:04:00.000Z");

      const rawJson = yield* store.listRequestReportTraces(REQUEST, ["raid_log_summary"], 1);

      assert.deepStrictEqual(rawJson, [{ tool: "raid_log_summary", result: "{not-json" }]);

      const unknownToolExit = yield* Effect.exit(store.listRequestReportTraces(REQUEST, ["other_tool"], 5));

      expectD1Failure(unknownToolExit, "reply.listRequestReportTraces");

      const nonStringDb: D1Database = {
        prepare() {
          const statement = d1.prepare("SELECT 'ah_price' AS tool, 42 AS result");

          return {
            bind() { return statement; },
            first: statement.first.bind(statement),
            all: statement.all.bind(statement),
            run: statement.run.bind(statement),
          };
        },
      };

      const nonStringExit = yield* Effect.exit(
        Effect.flatMap(ReplyStore, target => target.listRequestReportTraces(REQUEST, ["ah_price"], 5)).pipe(
          Effect.provide(ReplyStore.layer(nonStringDb)),
        ),
      );

      expectD1Failure(nonStringExit, "reply.listRequestReportTraces");
    }));
});

it.effect("maps synchronous D1 errors in ReplyStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(ReplyStore, store => store.readAnswerCardByReply(REPLY, CHANNEL)).pipe(
        Effect.provide(ReplyStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "reply.readAnswerCardByReply").cause, cause);
  }));
