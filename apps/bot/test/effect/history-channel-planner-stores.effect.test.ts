import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BotHistoryStore } from "../../src/stores/bot-history-store.ts";
import { ChannelContextStore } from "../../src/stores/channel-context-store.ts";
import { PlannerStore } from "../../src/stores/planner-store.ts";

const NOW = "2026-12-13T16:00:00.000Z";

layer(TestStoresLayer, { buildPerTest: true })("U51 stores", suite => {
  suite.effect("rolls back syncKnowledgeSections and syncRequestSearch batches on last-statement trigger abort", () =>
    Effect.gen(function* () {
      const { database, counted } = yield* TestDatabase;
      const history = yield* BotHistoryStore;

      database.prepare("INSERT INTO knowledge_sections (id, title, url, text) VALUES (1, 'Keep', '/keep', 'Original')").run();
      database.exec("CREATE TRIGGER abort_knowledge_last BEFORE INSERT ON knowledge_sections WHEN NEW.id = 2 BEGIN SELECT RAISE(ABORT, 'abort knowledge'); END");

      const knowledgeAttempt = yield* measureEffect(counted, Effect.exit(history.syncKnowledgeSections([
        { title: "One", url: "/1", text: "A" },
        { title: "Two", url: "/2", text: "B" },
      ])));

      expectD1Failure(knowledgeAttempt.value, "bot-history.syncKnowledgeSections");
      assert.strictEqual(knowledgeAttempt.counts.batches, 1);
      assert.deepStrictEqual(
        database.prepare("SELECT title, url, text FROM knowledge_sections ORDER BY id").all().map(row => ({ ...row })),
        [{ title: "Keep", url: "/keep", text: "Original" }],
      );
      database.exec("DROP TRIGGER abort_knowledge_last");

      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES ('500000000000000001', '400000000000000001', 'Mem', '300000000000000001', 'alpha', ?, '2026-12-13', 'gated', 'oldreason')").run(NOW);
      yield* history.syncRequestSearch("2026-12-11T16:00:00.000Z");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM past_requests_fts WHERE past_requests_fts MATCH 'oldreason'").get()?.["n"], 1);

      database.prepare("UPDATE bot_requests SET reason = 'newreason' WHERE message_id = '500000000000000001'").run();
      database.enableDefensive(false);
      database.exec("CREATE TRIGGER abort_fts_insert BEFORE INSERT ON past_requests_fts_content BEGIN SELECT RAISE(ABORT, 'abort fts'); END");

      const ftsAttempt = yield* Effect.exit(history.syncRequestSearch("2026-12-11T16:00:00.000Z"));
      expectD1Failure(ftsAttempt, "bot-history.syncRequestSearch");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM past_requests_fts WHERE past_requests_fts MATCH 'oldreason'").get()?.["n"], 1);
      database.exec("DROP TRIGGER abort_fts_insert");
      database.enableDefensive(true);
    }));

  suite.effect("maps synchronous D1 prepare failures across BotHistoryStore, ChannelContextStore, and PlannerStore", () =>
    Effect.gen(function* () {
      const fault = new SyntheticFault({ stage: "prepare" });
      const broken: D1Database = { prepare() { throw fault; } };

      const historyExit = yield* Effect.exit(Effect.flatMap(BotHistoryStore, store => store.listSkillTrace("r1")).pipe(Effect.provide(BotHistoryStore.layer(broken))));
      assert.strictEqual(expectD1Failure(historyExit, "bot-history.listSkillTrace").cause, fault);

      const channelExit = yield* Effect.exit(Effect.flatMap(ChannelContextStore, store => store.readDmOwner("c1")).pipe(Effect.provide(ChannelContextStore.layer(broken))));
      assert.strictEqual(expectD1Failure(channelExit, "channel-context.readDmOwner").cause, fault);

      const plannerExit = yield* Effect.exit(Effect.flatMap(PlannerStore, store => store.isActiveMember("m1")).pipe(Effect.provide(PlannerStore.layer(broken))));
      assert.strictEqual(expectD1Failure(plannerExit, "planner.isActiveMember").cause, fault);
    }));

  suite.effect("decodes readDmOwner and readAnchor rows and handles missing and malformed rows", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const channel = yield* ChannelContextStore;

      assert.strictEqual(yield* channel.readDmOwner("300000000000000001"), null);
      assert.strictEqual(yield* channel.readAnchor("500000000000000001", "400000000000000001"), null);

      database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES ('300000000000000001', '400000000000000001', ?)").run(NOW);
      assert.deepStrictEqual(yield* channel.readDmOwner("300000000000000001"), { user_id: "400000000000000001" });

      database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES ('300000000000000002', 'bad-user', ?)").run(NOW);
      const malformedOwner = yield* Effect.exit(channel.readDmOwner("300000000000000002"));
      assert.ok(expectD1Failure(malformedOwner, "channel-context.decodeDmOwner").cause instanceof Schema.SchemaError);

      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, reference_id, request_text, created_at, request_day) VALUES ('500000000000000001', '400000000000000001', 'Mem', '300000000000000001', '500000000000000000', 'hi', ?, '2026-12-13')").run(NOW);
      assert.deepStrictEqual(yield* channel.readAnchor("500000000000000001", "400000000000000001"), {
        channel_id: "300000000000000001",
        reference_id: "500000000000000000",
      });

      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, reference_id, request_text, created_at, request_day) VALUES ('500000000000000002', '400000000000000001', 'Mem', 'bad-channel', NULL, 'hi', ?, '2026-12-13')").run(NOW);
      assert.strictEqual(yield* channel.readAnchor("500000000000000002", "400000000000000001"), null);
    }));
});
