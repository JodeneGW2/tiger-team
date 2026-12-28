import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, type DiscordActionRow, type DiscordEmbed } from "@tiger/core/discord";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import type { D1PreparedStatement } from "@tiger/core/d1-types";
import { commandReply, pickerRow, type CommandInput } from "../src/command-context.ts";
import { e2eRoute, PRODUCTION_ORIGIN, type E2eStageEnv } from "../src/e2e-stage.ts";
import { editGuildRun } from "../src/events.ts";
import type { EventActor, EventMemberEnv } from "../src/events-access.ts";
import { decodeEventInput, dungeonOptions, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { EventStore } from "../src/events-store.ts";
import { processBotRunJob } from "../src/bot-runner.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { runJobId } from "../src/stores/run-store.ts";
import { StageProductionRefused, StageStore } from "../src/stores/stage-store.ts";
import { handleWarcraftLogsCommand, type LogCommandContext } from "../src/warcraftlogs-commands.ts";
import { MENU_PULLS } from "../src/warcraftlogs-text.ts";
import { fakePi, loopFixture, MEMBER, REQUEST } from "./bot-loop-fixture.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { run, runPure } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, MEMBER_ID, NOW, QUOTA, reportBody, testFight, fixture as wclFixture } from "./warcraftlogs-fixture.ts";

const SECRET = "test-form-secret-at-least-32-chars!";

const STAGE_ORIGIN = "https://stage.tigerteam.test";

const EVENT_ID = "abcdef0123456789";

const GUILD_ID = "200000000000000001";

const CHANNEL_ID = "300000000000000001";

const OFFICER_ID = "400000000000000003";

const T0 = "2026-12-16T18:00:00.000Z";

const T1 = "2026-12-16T18:05:00.000Z";

const STARTS_AT = "2026-12-20T01:00:00.000Z";

const ENDS_AT = "2026-12-20T03:00:00.000Z";

const replyBodySchema = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }),
    components: Schema.optional(Schema.Array(Schema.Struct({
      type: Schema.Literal(1),
      components: Schema.Array(Schema.Union([
        Schema.Struct({
          type: Schema.Literal(2),
          style: Schema.Finite,
          label: Schema.optional(Schema.String),
          custom_id: Schema.optional(Schema.String),
          disabled: Schema.optional(Schema.Boolean),
        }),
        Schema.Struct({
          type: Schema.Literal(3),
          custom_id: Schema.String,
          placeholder: Schema.optional(Schema.String),
          min_values: Schema.optional(Schema.Finite),
          max_values: Schema.optional(Schema.Finite),
          options: Schema.Array(Schema.Struct({
            label: Schema.String,
            value: Schema.String,
            description: Schema.optional(Schema.String),
            default: Schema.optional(Schema.Boolean),
          })),
        }),
      ])),
    }))),
    embeds: Schema.optional(Schema.Array(Schema.Struct({
      title: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
      color: Schema.optional(Schema.Finite),
    }))),
  }),
});

const decodeReplyBody = Schema.decodeUnknownSync(replyBodySchema);

test("StageStore and e2eRoute preserve statement order, bound values, missing result sets, and production refusal before DB calls", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const counted = countD1(d1);
  const calls: { readonly sql: string; readonly params: readonly (string | number | null)[] }[] = [];

  const prepared = new WeakMap<object, D1PreparedStatement>();

  const wrap = (stmt: D1PreparedStatement): ReturnType<ReturnType<E2eStageEnv["DB"]["prepare"]>["bind"]> => {
    const token = { bind: (...values: readonly (string | number | null)[]) => wrap(stmt.bind(...values)) };
    prepared.set(token, stmt);

    return token;
  };

  const stageDb: E2eStageEnv["DB"] = {
    prepare: sql => ({
      bind: (...values) => {
        calls.push({ sql, params: values });

        return wrap(counted.prepare(sql).bind(...values));
      },
    }),
    batch: statements => {
      const batch = counted.batch;
      assert.ok(batch !== undefined);

      const unwrapped = statements.map(item => {
        const stmt = prepared.get(item);
        assert.ok(stmt !== undefined);

        return stmt;
      });

      return batch.call(counted, unwrapped);
    },
  };

  const refusedExit = await runPure(
    Effect.exit(
      Effect.provide(
        Effect.flatMap(StageStore, store => store.runBatch(PRODUCTION_ORIGIN, [{ sql: "SELECT 1 AS n" }])),
        StageStore.layer(stageDb),
      ),
    ),
  );

  assert.ok(Exit.isFailure(refusedExit));
  const failure = Cause.findErrorOption(refusedExit.cause);
  assert.ok(Option.isSome(failure));
  assert.equal(failure.value.operation, "stage.runBatch");
  assert.ok(failure.value.cause instanceof StageProductionRefused);
  assert.equal(calls.length, 0);
  assert.deepEqual(counted.counts(), { statements: 0, batches: 0 });

  const env: E2eStageEnv = { PUBLIC_SITE_ORIGIN: STAGE_ORIGIN, E2E_KEY: "stage-secret", DB: stageDb };
  const prodEnv: E2eStageEnv = { PUBLIC_SITE_ORIGIN: PRODUCTION_ORIGIN, E2E_KEY: "stage-secret", DB: stageDb };
  const worker = { async scheduled() {} };

  const prodResponse = await e2eRoute(
    new Request(`${PRODUCTION_ORIGIN}/__e2e/sql`, {
      method: "POST",
      headers: { Authorization: "Bearer stage-secret" },
      body: JSON.stringify({ statements: [{ sql: "SELECT 1 AS n" }] }),
    }),
    prodEnv,
    worker,
  );

  assert.equal(prodResponse, null);
  assert.equal(calls.length, 0);

  const response = await e2eRoute(
    new Request(`${STAGE_ORIGIN}/__e2e/sql`, {
      method: "POST",
      headers: { Authorization: "Bearer stage-secret" },
      body: JSON.stringify({
        statements: [
          { sql: "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)", params: ["alpha", "one", T0, "stage"] },
          { sql: "SELECT key, value FROM settings WHERE key = ?", params: ["alpha"] },
          { sql: "SELECT key FROM settings WHERE key = ?", params: ["missing"] },
        ],
      }),
    }),
    env,
    worker,
  );

  assert.ok(response !== null);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [null, [{ key: "alpha", value: "one" }], []]);
  assert.deepEqual(calls, [
    { sql: "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)", params: ["alpha", "one", T0, "stage"] },
    { sql: "SELECT key, value FROM settings WHERE key = ?", params: ["alpha"] },
    { sql: "SELECT key FROM settings WHERE key = ?", params: ["missing"] },
  ]);
});

test("editGuildRun transitions options, ids, labels, and capacity across dungeon, battleground, general, and raid edits", async t => {
  const storeDb = new DatabaseSync(":memory:");
  const store = new EventStore(sqliteEventSql(storeDb));
  const { database, d1 } = openMigratedDatabase();
  t.after(() => {
    storeDb.close();
    database.close();
  });

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER_ID, T0);

  const created = store.create(EVENT_ID, decodeEventInput({
    kind: "dungeon",
    title: "Evening Run",
    startsAt: STARTS_AT,
    endsAt: ENDS_AT,
    timeZone: "UTC",
    channelId: CHANNEL_ID,
    status: "published",
    capacity: 5,
    createThread: true,
    reminderMinutes: [],
    options: dungeonOptions,
  }), OFFICER_ID, T0);

  assert.ok("event" in created);

  const stub: EventObjectStub = {
    create: async () => ({ error: "unsupported", status: 400 }),
    read: async () => store.read(),
    signup: async () => ({ error: "unsupported", status: 400 }),
    edit: async (input, version, now, options) => store.edit(input, version, now, options),
    transition: async () => ({ error: "unsupported", status: 400 }),
    wake: async () => undefined,
  };

  const objects: EventNamespace = { getByName: () => stub };

  const env: EventMemberEnv & { readonly DB: typeof d1 } = {
    DB: d1,
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_GUILD_ID: GUILD_ID,
    FORM_SECRET: SECRET,
  };

  const transport = withDiscordGlobalLimit(async input => {
    const url = String(input);

    if (url.endsWith("/users/@me")) {
      return Response.json({ id: "100000000000000001" });
    }

    if (url.endsWith(`/guilds/${GUILD_ID}/channels`)) {
      return Response.json([{ id: CHANNEL_ID, guild_id: GUILD_ID, name: "lfg", type: 0, permission_overwrites: [] }]);
    }

    if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
      return Response.json([{ id: GUILD_ID, name: "@everyone", permissions: String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n)) }]);
    }

    if (url.includes(`/guilds/${GUILD_ID}/members/`)) {
      return Response.json({ user: { id: OFFICER_ID }, roles: [] });
    }

    return Response.json({});
  }, createDiscordGlobalLimit());

  const actor: EventActor = {
    memberId: OFFICER_ID,
    displayName: "Officer",
    roles: [],
    canManage: true,
    isOwner: false,
  };

  const toBg = await run(env, editGuildRun(env, objects, transport, actor, EVENT_ID, { kind: "battleground", capacity: 15 }, 1, T1));
  assert.ok("event" in toBg);
  assert.equal(toBg.event.kind, "battleground");
  assert.equal(toBg.event.capacity, 15);
  assert.deepEqual(toBg.event.options.map(o => ({ id: o.id, label: o.label, capacity: o.capacity })), [
    { id: "player", label: "Player", capacity: null },
  ]);

  const missingRaidSize = await run(env, editGuildRun(env, objects, transport, actor, EVENT_ID, { kind: "raid" }, toBg.event.version, T1));
  assert.ok("error" in missingRaidSize);
  assert.equal(missingRaidSize.status, 400);

  const toRaid = await run(env, editGuildRun(env, objects, transport, actor, EVENT_ID, {
    kind: "raid",
    official: false,
    raid: { size: 10, roles: { tank: 2, healer: 2, dps: 6 } },
  }, toBg.event.version, T1));

  assert.ok("event" in toRaid, JSON.stringify(toRaid));
  assert.equal(toRaid.event.kind, "raid");
  assert.equal(toRaid.event.capacity, 10);
  assert.deepEqual(toRaid.event.options.map(o => ({ id: o.id, label: o.label, capacity: o.capacity })), [
    { id: "tank", label: "Tank", capacity: 2 },
    { id: "healer", label: "Healer", capacity: 2 },
    { id: "dps", label: "DPS", capacity: 6 },
  ]);

  const backToDungeon = await run(env, editGuildRun(env, objects, transport, actor, EVENT_ID, { kind: "dungeon" }, toRaid.event.version, T1));
  assert.ok("event" in backToDungeon);
  const dungeonEvent: GuildEvent = backToDungeon.event;
  assert.equal(dungeonEvent.kind, "dungeon");
  assert.equal(dungeonEvent.capacity, 5);
  assert.deepEqual(dungeonEvent.options.map(o => ({ id: o.id, label: o.label, capacity: o.capacity })), [
    { id: "tank", label: "Tank", capacity: 1 },
    { id: "healer", label: "Healer", capacity: 1 },
    { id: "dps", label: "DPS", capacity: 3 },
  ]);

  const toGeneral = await run(env, editGuildRun(env, objects, transport, actor, EVENT_ID, {
    kind: "event",
    capacity: 12,
    roles: [{ label: "Lead", capacity: 2 }, { label: "Scout", capacity: 4 }],
  }, dungeonEvent.version, T1));

  assert.ok("event" in toGeneral);
  assert.equal(toGeneral.event.kind, "general");
  assert.equal(toGeneral.event.capacity, 12);
  assert.deepEqual(toGeneral.event.options.map(o => ({ id: o.id, label: o.label, capacity: o.capacity })), [
    { id: "role4", label: "Lead", capacity: 2 },
    { id: "role5", label: "Scout", capacity: 4 },
  ]);
});

test("commandReply handles plain text, embeds, button rows, select rows, empty arrays, and length limits", async () => {
  const plain = decodeReplyBody(await commandReply("Plain text").json());
  assert.equal(plain.data.content, "Plain text");
  assert.equal(plain.data.components, undefined);
  assert.equal(plain.data.embeds, undefined);

  const buttonRow: DiscordActionRow = {
    type: 1,
    components: [{ type: 2, style: 1, label: "Confirm", custom_id: "confirm_1", disabled: false }],
  };

  const selectRow = pickerRow("pick_1", "Choose one", [
    { label: "First", value: "1", description: "Option one" },
    { label: "Second", value: "2" },
  ]);

  const embeds: readonly DiscordEmbed[] = [{ title: "Summary", description: "Details", color: 0xe69644 }];

  const rich = decodeReplyBody(await commandReply("Pick", [buttonRow, selectRow], embeds).json());
  assert.equal(rich.data.components?.length, 2);
  assert.equal(rich.data.components?.[0]?.components[0]?.type, 2);
  assert.equal(rich.data.components?.[1]?.components[0]?.type, 3);
  assert.deepEqual(rich.data.embeds, [{ title: "Summary", description: "Details", color: 0xe69644 }]);

  const emptyArrays = decodeReplyBody(await commandReply("", [], []).json());
  assert.deepEqual(emptyArrays.data.components, []);
  assert.deepEqual(emptyArrays.data.embeds, []);

  assert.throws(() => commandReply("x".repeat(2_001)), RangeError);
});

test("bot-requests sends typed JSON and multipart report-card payloads with nonce, reference, mentions, components, and attachments", async t => {
  const f = loopFixture();
  t.after(() => { f.close(); });

  const reportPayload = JSON.stringify({
    answer: "Lotus is cheapest right now.",
    discord: { source: "ah_price", kind: "StatGrid" },
    fallback: "Lotus fallback.",
  });

  const pi = fakePi([], JSON.stringify({ compose: "Prices for Lotus", source: "ah_price" }), undefined, reportPayload);
  Object.assign(f.env, {
    PI_AGENT: pi.service,
    BROWSER: {
      quickAction: async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "Content-Type": "image/png" } }),
    },
  });

  await f.mention();

  f.database.prepare(
    "INSERT INTO planner_tool_traces(request_id, round, call_id, tool, arguments, result, created_at) VALUES (?, 0, 'price', 'ah_price', '{}', ?, ?)",
  ).run(
    REQUEST,
    JSON.stringify({ status: "ok", itemId: 1, name: "Lotus", minPrice: 12300, medianPrice: 13500, quantity: 14, listings: 6, syncedAt: NOW, history: null }),
    NOW,
  );

  let multipartPayload: string | null = null;
  let uploadedBlob: Blob | null = null;

  const transport: typeof fetch = async (input, init) => {
    if (init?.body instanceof FormData) {
      const file = init.body.get("files[0]");
      uploadedBlob = file instanceof Blob ? file : null;
      multipartPayload = String(init.body.get("payload_json"));

      return f.transport(input, { ...init, body: multipartPayload });
    }

    return f.transport(input, init);
  };

  const job = await run(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "bot-runner" }, { id: runJobId(REQUEST) })));
  assert.ok(job !== null);

  await run(f.env, processBotRunJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), new Date().toISOString()));

  assert.ok(uploadedBlob !== null);
  assert.ok(multipartPayload !== null);

  const decoded = Schema.decodeUnknownSync(Schema.Struct({
    content: Schema.String,
    flags: Schema.Finite,
    nonce: Schema.String,
    enforce_nonce: Schema.Literal(true),
    allowed_mentions: Schema.Struct({
      parse: Schema.Array(Schema.String),
      users: Schema.Array(Schema.String),
    }),
    message_reference: Schema.Struct({
      message_id: Schema.String,
      fail_if_not_exists: Schema.Literal(false),
    }),
    embeds: Schema.Array(Schema.Struct({
      color: Schema.Finite,
      image: Schema.Struct({ url: Schema.String }),
    })),
    components: Schema.Array(Schema.Struct({
      type: Schema.Literal(1),
      components: Schema.Array(Schema.Struct({
        type: Schema.Literal(2),
        style: Schema.Finite,
        label: Schema.String,
      })),
    })),
    attachments: Schema.Array(Schema.Struct({
      id: Schema.Literal(0),
      filename: Schema.Literal("report.png"),
      description: Schema.String,
    })),
  }))(JSON.parse(multipartPayload));

  assert.equal(decoded.content, `<@${MEMBER}> Lotus is cheapest right now.`);
  assert.deepEqual(decoded.allowed_mentions, { parse: [], users: [MEMBER] });
  assert.equal(decoded.message_reference.message_id, REQUEST);
  assert.ok(decoded.nonce.length > 0);
  assert.equal(decoded.embeds[0]?.image.url, "attachment://report.png");
  assert.equal(decoded.components[0]?.components[0]?.type, 2);
  assert.match(decoded.attachments[0]?.description ?? "", /Lotus/u);

  const plainFixture = loopFixture();
  t.after(() => { plainFixture.close(); });
  Object.assign(plainFixture.env, { PI_AGENT: fakePi([], "Plain answer.").service });
  await plainFixture.mention();

  let jsonPayload: string | null = null;

  const jsonTransport: typeof fetch = async (input, init) => {
    if (Schema.is(Schema.String)(init?.body)) {
      jsonPayload = init.body;
    }

    return plainFixture.transport(input, init);
  };

  const plainJob = await run(plainFixture.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "bot-runner" }, { id: runJobId(REQUEST) })));
  assert.ok(plainJob !== null);

  await run(plainFixture.env, processBotRunJob(plainJob, plainFixture.env, withDiscordGlobalLimit(jsonTransport, createDiscordGlobalLimit()), new Date().toISOString()));
  assert.ok(jsonPayload !== null);

  const plainDecoded = Schema.decodeUnknownSync(Schema.Struct({
    content: Schema.String,
    nonce: Schema.String,
    enforce_nonce: Schema.Literal(true),
    allowed_mentions: Schema.Struct({
      parse: Schema.Array(Schema.String),
      users: Schema.Array(Schema.String),
    }),
    message_reference: Schema.Struct({
      message_id: Schema.String,
      fail_if_not_exists: Schema.Literal(false),
    }),
  }))(JSON.parse(jsonPayload));

  assert.equal(plainDecoded.content, `<@${MEMBER}> Plain answer.`);
  assert.deepEqual(plainDecoded.allowed_mentions, { parse: [], users: [MEMBER] });
  assert.equal(plainDecoded.message_reference.message_id, REQUEST);
  assert.ok(plainDecoded.nonce.length > 0);
});

test("Warcraft Logs commands render first/last pull disabled buttons, empty menus, and menu limits", async t => {
  const f = wclFixture();
  t.after(() => { f.database.close(); });
  f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'x', ?)").run(CODE, NOW);

  const makeCommand = (entries: readonly (readonly [string, string | number])[]): CommandInput => ({
    id: "cmd-1",
    actorId: MEMBER_ID,
    token: "tok",
    channelId: CHANNEL_ID,
    name: "wcl",
    path: ["wcl", "show"],
    values: new Map([["raid", "1"], ...entries]),
    users: {},
  });

  const makeCtx = (fake: FakeWcl): LogCommandContext => ({
    env: { ...ENV_SECRETS, FORM_SECRET: SECRET },
    transport: fake.fetch,
    now: NOW,
  });

  const requireReply = async (response: Response | null) => {
    assert.ok(response !== null);

    return decodeReplyBody(await response.json());
  };

  const standardCtx = makeCtx(new FakeWcl().standard());
  const firstPull = await requireReply(await run(f.db, handleWarcraftLogsCommand(makeCommand([["fight", 2]]), standardCtx)));
  assert.equal(firstPull.data.components?.length, 2);
  const firstStepRow = firstPull.data.components?.[1]?.components;
  assert.ok(firstStepRow !== undefined && firstStepRow[0]?.type === 2 && firstStepRow[1]?.type === 2);
  assert.equal(firstStepRow[0].label, "< First pull");
  assert.equal(firstStepRow[0].disabled, true);
  assert.equal(firstStepRow[1].label, "Pull 2 >");
  assert.equal(firstStepRow[1].disabled, false);

  const lastPull = await requireReply(await run(f.db, handleWarcraftLogsCommand(makeCommand([["fight", 4]]), standardCtx)));
  const lastStepRow = lastPull.data.components?.[1]?.components;
  assert.ok(lastStepRow !== undefined && lastStepRow[0]?.type === 2 && lastStepRow[1]?.type === 2);
  assert.equal(lastStepRow[0].label, "< Pull 2");
  assert.equal(lastStepRow[0].disabled, false);
  assert.equal(lastStepRow[1].label, "Last pull >");
  assert.equal(lastStepRow[1].disabled, true);

  f.database.exec("DELETE FROM wcl_report_cache");

  const emptyFake = new FakeWcl().standard().on("ReportFights", () => ({
    reportData: { report: reportBody(CODE, { fights: [testFight(1, 0, "Trash", true, 60, 120, 0)] }) },
    rateLimitData: QUOTA,
  }));

  const emptySummary = await requireReply(await run(f.db, handleWarcraftLogsCommand(makeCommand([]), makeCtx(emptyFake))));
  assert.equal(emptySummary.data.components, undefined);

  f.database.exec("DELETE FROM wcl_report_cache");

  const manyFights = Array.from({ length: MENU_PULLS + 5 }, (_, index) =>
    testFight(index + 1, 601, `Boss ${index + 1}`, index === MENU_PULLS + 4, 100 + index * 150, 120, index === MENU_PULLS + 4 ? 0 : 25));

  const cappedFake = new FakeWcl().standard().on("ReportFights", () => ({
    reportData: { report: reportBody(CODE, { fights: manyFights }) },
    rateLimitData: QUOTA,
  }));

  const cappedSummary = await requireReply(await run(f.db, handleWarcraftLogsCommand(makeCommand([]), makeCtx(cappedFake))));
  const selectComp = cappedSummary.data.components?.[0]?.components[0];
  assert.ok(selectComp !== undefined && selectComp.type === 3);
  assert.equal(selectComp.options.length, MENU_PULLS);
  assert.equal(selectComp.options[0]?.value, "6");
  assert.equal(selectComp.options.at(-1)?.value, String(MENU_PULLS + 5));
});
