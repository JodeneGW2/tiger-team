import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { commandDispatcher } from "../src/command-dispatch.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { isValidUrl, looseStruct } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { handleRequest, type Env } from "../src/index.ts";
import { EventStore } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { dungeonLauncherMessage, openDungeonForm, parseDungeonForm } from "../src/dungeon-form.ts";
import { signCommandId, verifyCommandId } from "../src/command-context.ts";
import { processRaidCommandJob, runRaidCommandMaintenance } from "../src/raid-commands.ts";
import * as Schema from "effect/Schema";
import { strictFields } from "../../../packages/core/src/schema.ts";
import { dungeonOptions, eventOptionSchema } from "../src/events-domain.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { createInteractionSigner, run } from "./run-effect.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const GUILD = "200000000000000001";

const ACTOR = "400000000000000001";

const OTHER = "400000000000000002";

const BOT = "100000000000000001";

const CHANNEL = "300000000000000001";

const ROLE = "600000000000000001";

const SECRET = "synthetic-dungeon-form-key-32-characters";

const permissions = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n));

const reply = Schema.Struct({ type: Schema.Finite, data: Schema.optional(Schema.Struct({ custom_id: Schema.optional(Schema.String), content: Schema.optional(Schema.String), flags: Schema.optional(Schema.Finite), title: Schema.optional(Schema.String), components: Schema.optional(Schema.Array(Schema.Unknown)) })) });

const launcherRows = Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Union([
  Schema.Struct({ type: Schema.Literal(2), style: Schema.Literal(1), label: Schema.String, custom_id: Schema.String }),
  Schema.Struct({ type: Schema.Literal(2), style: Schema.Literal(5), label: Schema.String, url: Schema.String.check(Schema.makeFilter(isValidUrl)) }),
])) }));

const message = looseStruct({ id: Schema.String, content: Schema.optional(Schema.String), components: Schema.optional(Schema.Array(Schema.Unknown)) });

function opening(offset = 0): string {
  return ((BigInt(Date.parse(NOW) + offset) - 1420070400000n) << 22n).toString();
}

function command(action = "create", id = opening()) {
  return { id, type: 2 as const, application_id: BOT, guild_id: GUILD, channel_id: CHANNEL, token: "synthetic-interaction", member: { user: { id: ACTOR } },
    data: action === "create" ? { name: "dungeon", options: [{ type: 1 as const, name: action }] }
      : { name: "officer", options: [{ type: 2 as const, name: "events", options: [{ type: 1 as const, name: action }] }] } };
}

function components(changes: Readonly<Record<string, string>> = {}) {
  const values = { dungeon: "The Steamvault", start: "2026-11-05T20:00", notes: "Bring potions.", ...changes };

  return [...Object.entries(values).map(([custom_id, value]) => ({ type: 18, component: { type: 4, custom_id, value } })),
    { type: 18, component: { type: 3, custom_id: "duration", values: ["120"] } }];
}

function control(customId: string, type = 3, id = opening(1), fields: readonly unknown[] = []) {
  return { id, type, application_id: BOT, guild_id: GUILD, channel_id: CHANNEL, token: "synthetic-interaction", member: { user: { id: ACTOR } },
    data: type === 5 ? { custom_id: customId, components: fields } : { custom_id: customId } };
}

function sqliteStore() {
  const database = new DatabaseSync(":memory:");

  return { store: new EventStore(sqliteEventSql(database)), database };
}

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(ACTOR, NOW);
  const stores = new Map<string, ReturnType<typeof sqliteStore>>();
  const patches: unknown[] = [];
  const posts: (typeof message.Type)[] = [];
  const queued: string[] = [];
  const state = { block: false, dbCalls: 0, fetchCalls: 0, membership: true, officer: true, memberPosting: true, channel: true, bot: true, thread: true, lfgCount: 1, losePost: false, blockAuth: false };
  let releaseAuth = (): void => {};

  const auth = new Promise<void>(resolve => { releaseAuth = resolve; });

  const db: D1Database = { batch: statements => d1.batch(statements), prepare(query) {
    state.dbCalls++;
    assert.equal(state.block, false, "the opener must not use D1");

    return d1.prepare(query);
  } };

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: db, ASSETS: { async fetch() { throw new Error("No assets in interaction tests"); } },
    DISCORD_PUBLIC_KEY: "", DISCORD_APPLICATION_ID: BOT, DISCORD_CLIENT_SECRET: "synthetic-client", DISCORD_BOT_TOKEN: "synthetic-bot", DISCORD_GUILD_ID: GUILD,
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL, DISCORD_APPLY_CHANNEL_ID: CHANNEL, DISCORD_TRIAL_ROLE_ID: ROLE, DISCORD_RAID_CHANNEL_ID: CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: CHANNEL, DISCORD_OFFICERS_CHANNEL_ID: CHANNEL, DISCORD_PREP_CHANNEL_ID: CHANNEL,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: ROLE }), FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test",
    FILES: { async get() { return null; } }, JOBS: { async send(input) { queued.push(input.id); } }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "" }; } }, AI_GATEWAY_NAME: "synthetic", AI_REVIEW_MODEL: "synthetic", 
    EVENT_OBJECT: { getByName(id) {
      const owner = () => {
        const current = stores.get(id);

        if (current !== undefined) return current.store;
        const entry = sqliteStore();

        stores.set(id, entry);

        return entry.store;
      };

      return {
        peekCreate: async (...args) => stores.get(id)?.store.peekCreate(...args) ?? null,
        create: async (eventId, input, creatorId, now, seriesId) => {
          const result = owner().create(eventId, input, creatorId, now, seriesId);

          if ("event" in result) await db.prepare("INSERT OR IGNORE INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, result.event.channelId, result.event.startsAt, result.event.status, result.event.createdAt).run();

          return result;
        },
        read: async () => stores.get(id)?.store.read() ?? null,
        signup: async (...args) => owner().signup(...args),
        edit: async (...args) => owner().edit(...args),
        transition: async (...args) => owner().transition(...args),
        wake: async () => {},
      };
    } },
  };

  const transport: typeof fetch = async (input, init) => {
    state.fetchCalls++;
    assert.equal(state.block, false, "the opener must not use Discord");
    const path = new URL(String(input)).pathname;

    if (path.includes("/webhooks/")) { patches.push(JSON.parse(String(init?.body)));

      return Response.json({}); }

    if (path.endsWith(`/members/${ACTOR}`)) {
      if (state.blockAuth) await auth;

      return state.membership ? Response.json({ user: { id: ACTOR, username: "Officer" }, roles: state.officer ? [ROLE] : [] }) : new Response(null, { status: 404 });
    }

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: OTHER });

    if (path.endsWith("/roles")) return Response.json([{ id: GUILD, permissions }, { id: ROLE, permissions }]);

    if (path.endsWith("/channels")) return Response.json(Array.from({ length: state.lfgCount }, (_, index) => ({ id: String(BigInt(CHANNEL) + BigInt(index)), guild_id: GUILD, name: "lfg", type: 0,
      permission_overwrites: [
        ...state.channel ? [] : [{ id: ACTOR, type: 1, allow: "0", deny: String(1n << 10n) }],
        ...state.memberPosting ? [] : [{ id: ACTOR, type: 1, allow: "0", deny: String((1n << 11n) | (1n << 14n)) }],
        ...state.bot ? [] : [{ id: BOT, type: 1, allow: "0", deny: String(1n << 11n) }],
        ...state.thread ? [] : [{ id: BOT, type: 1, allow: "0", deny: String(1n << 35n) }],
      ] })));

    if (path.endsWith("/users/@me")) return Response.json({ id: BOT });

    if (path.endsWith(`/members/${BOT}`)) return Response.json({ user: { id: BOT }, roles: [ROLE] });

    if (path.endsWith(`/channels/${CHANNEL}/messages`)) {
      if (init?.method === "POST") {
        posts.push(Schema.decodeUnknownSync(message)({ id: "900000000000000001", ...JSON.parse(String(init.body)) }));

        if (state.losePost) { state.losePost = false; throw new Error("Synthetic lost post reply"); }

        return Response.json(posts.at(-1));
      }

      return Response.json(posts.map(post => ({ author: { id: BOT }, ...post })));
    }

    throw new Error(`Unexpected Discord path ${path}`);
  };

  return { database, env, state, patches, posts, stores, queued, transport, releaseAuth,
    async send(payload: {
      readonly id: string; readonly type: number; readonly application_id: string; readonly guild_id?: string | undefined;
      readonly channel_id: string; readonly token: string; readonly member: { readonly user: { readonly id: string } };
      readonly data: Parameters<ReturnType<typeof commandDispatcher>>[0]["data"] | ReturnType<typeof control>["data"];
    }) {
      const { sign, publicKey } = await createInteractionSigner("https://tiger.test");
      const tasks: Promise<void>[] = [];
      const { guild_id, ...fields } = payload;
      const request = await sign(Schema.decodeUnknownSync(Schema.Json)(guild_id === undefined ? fields : payload));

      const response = await handleRequest(request, { ...env, DISCORD_PUBLIC_KEY: publicKey },
        { waitUntil(task) { tasks.push(task); } }, undefined, transport, () => new Date(NOW));

      return { response, tasks, async result() { await Promise.all(tasks);

        return Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String }))(patches.at(-1)).content; } };
    },
    close() { database.close();

 for (const entry of stores.values()) entry.database.close(); },
  };
}

async function saveId() {
  return Schema.decodeUnknownSync(reply)(await (await openDungeonForm(ACTOR, opening(), SECRET)).json()).data?.custom_id ?? assert.fail("Missing form ID");
}

test("the retired slash command is refused and the signed shared button keeps the native form", async () => {
  const f = fixture();

  try {
    f.state.block = true;
    const retired = await f.send(command());

    assert.equal(Schema.decodeUnknownSync(reply)(await retired.response.json()).type, 4);
    assert.equal(retired.tasks.length, 0);
    const form = Schema.decodeUnknownSync(reply)(await (await openDungeonForm(ACTOR, opening(), SECRET)).json());

    assert.equal(form.type, 9);
    assert.equal(form.data?.custom_id?.length, 98);
    assert.equal(form.data?.title, "Organize a run");
    assert.equal(form.data?.components?.length, 4);
    const labels = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.Literal(18), label: Schema.String.check(Schema.isMaxLength(45)), description: Schema.String.check(Schema.isMaxLength(100)), component: looseStruct({ custom_id: Schema.String.check(Schema.isMaxLength(100)) }) })))(form.data?.components);

    assert.deepEqual(labels.map(field => field.component.custom_id), ["dungeon", "start", "duration", "notes"]);
    assert.match(labels[1]?.label ?? "", /Central Time/u);
    assert.match(labels[0]?.description ?? "", /1 tank, 1 healer, and 3 DPS/u);
    assert.match(labels[2]?.description ?? "", /30 minutes/u);
    const launcher = await dungeonLauncherMessage(SECRET, f.env.PUBLIC_SITE_ORIGIN);
    const buttons = Schema.decodeUnknownSync(launcherRows)(launcher.components);
    const opener = buttons[0]?.components[0];

    assert.ok(opener?.style === 1);
    assert.deepEqual(buttons[0]?.components[1], { type: 2, style: 5, label: "Open events", url: "https://tiger.test/events" });
    const button = await f.send(control(opener.custom_id, 3, opening()));

    assert.deepEqual(await button.response.json(), form);
    assert.equal(f.state.dbCalls, 0);
    assert.equal(f.state.fetchCalls, 0);
  } finally { f.close(); }
});

test("launcher site link uses the configured public origin and refuses non-web schemes", async () => {
  const launcher = await dungeonLauncherMessage(SECRET, "https://events.example/saved-path?event=user-input#fragment");
  const rows = Schema.decodeUnknownSync(launcherRows)(launcher.components);

  assert.deepEqual(rows[0]?.components[1], { type: 2, style: 5, label: "Open events", url: "https://events.example/events" });
  await assert.rejects(dungeonLauncherMessage(SECRET, "javascript:alert(1)"), /HTTP or HTTPS/u);
  await assert.rejects(dungeonLauncherMessage(SECRET, "invalid-origin"), TypeError);
});

test("snowflake bounds fit the custom ID limit and malformed opener identities are refused", async () => {
  const f = fixture();

  try {
    f.state.block = true;
    const maximum = "18446744073709551615";
    const opener = await signCommandId("dungeon", "open", "runs", SECRET);
    const opened = await f.send({ ...control(opener, 3, maximum), member: { user: { id: maximum } } });
    const form = Schema.decodeUnknownSync(reply)(await opened.response.json());

    assert.equal(form.type, 9);
    assert.equal(form.data?.custom_id?.length, 98);
    const tooLarge = await f.send(control(opener, 3, "18446744073709551616"));

    assert.equal(Schema.decodeUnknownSync(reply)(await tooLarge.response.json()).type, 4);
    const invalid = await f.send(control(await signCommandId("dungeon", "open", "other", SECRET)));

    assert.equal(Schema.decodeUnknownSync(reply)(await invalid.response.json()).type, 4);
    const tampered = await f.send(control(`tiger-team:command:dungeon:open:runs:${"A".repeat(43)}`));

    assert.equal(Schema.decodeUnknownSync(reply)(await tampered.response.json()).type, 4);
    assert.equal(f.state.dbCalls, 0);
    assert.equal(f.state.fetchCalls, 0);
    const shared = await signCommandId("dungeon", "open", "runs", SECRET);
    const modalOpen = await f.send(control(shared, 5, opening(), []));

    assert.deepEqual(await modalOpen.response.json(), { type: 5, data: { flags: 64 } });
    f.state.block = false;
    assert.match(await modalOpen.result(), /invalid/u);
  } finally { f.close(); }
});

test("native submission acknowledges privately before slow membership and creates canonical state", async () => {
  const f = fixture();

  try {
    f.state.blockAuth = true;
    f.state.officer = false;
    f.state.memberPosting = false;
    const submit = await f.send(control(await saveId(), 5, opening(1), components()));

    assert.deepEqual(await submit.response.json(), { type: 5, data: { flags: 64 } });
    assert.equal(f.patches.length, 0);
    assert.equal(f.stores.size, 0);
    f.releaseAuth();
    assert.match(await submit.result(), /^Run created\. Discord delivery is queued\. https:\/\/tiger.test\/events\?event=/u);
    const id = (await applicationDigest(`event:${ACTOR}:${opening()}:0`)).slice(0, 16);
    const store = f.stores.get(id)?.store;
    const event = store?.read();

    assert.ok(event);
    assert.equal(event.title, "The Steamvault");
    assert.equal(event.kind, "dungeon");
    assert.equal(event.createThread, true);
    assert.equal(event.channelId, CHANNEL);
    assert.equal(event.capacity, 5);
    assert.deepEqual(event.options, dungeonOptions.map(option => Schema.decodeUnknownSync(eventOptionSchema, strictFields)(option)));
    assert.deepEqual(event.reminderMinutes, [30]);
    assert.equal(event.startsAt, "2026-11-06T02:00:00.000Z");
    assert.equal(event.endsAt, "2026-11-06T04:00:00.000Z");
    store?.signup(OTHER, "Member", "tank", NOW);
    const before = store?.read();
    const again = await f.send(control(await saveId(), 5, opening(2), components()));

    assert.match(await again.result(), /^Run created/u);
    assert.deepEqual(store?.read(), before, "a new submit ID retains the event and roster");
    assert.equal(f.database.prepare("SELECT count(*) AS n FROM event_index").get()?.n, 1);
    const conflict = await f.send(control(await saveId(), 5, opening(3), components({ dungeon: "Changed dungeon" })));

    assert.match(await conflict.result(), /request key|different|already/u);
    assert.deepEqual(store?.read(), before);
  } finally { f.releaseAuth(); f.close(); }
});

test("API and modal use the same fixed dungeon shape and reminder default", async () => {
  const f = fixture();

  try {
    const submitted = await f.send(control(await saveId(), 5, opening(1), components()));
    await submitted.result();
    const modal = [...f.stores.values()][0]?.store.read();

    assert.ok(modal);
    const session = "a".repeat(32);
    f.database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(await applicationDigest(session), ACTOR, "2026-11-03T18:00:00Z");
    const { title, description, startsAt, endsAt, timeZone } = modal;

    const api = await handleRequest(new Request("https://tiger.test/events/api/dungeons", { method: "POST", headers: {
      Cookie: `tt_event_session=${session}`, Origin: "https://tiger.test", "Content-Type": "application/json", "Idempotency-Key": "api-native-parity-12345",
      "X-CSRF-Token": await applicationSignatures(SECRET).sign("csrf", `events:${session}`),
    }, body: JSON.stringify({ title, description, startsAt, endsAt, timeZone }) }), f.env, { waitUntil() {} }, undefined, f.transport, () => new Date(NOW));

    assert.equal(api.status, 201);
    const { id: _apiId, ...apiEvent } = Schema.decodeUnknownSync(looseStruct({ id: Schema.String }))(await api.json());
    const { id: _modalId, ...modalEvent } = modal;

    assert.deepEqual(apiEvent, modalEvent);
  } finally { f.close(); }
});

test("guild provenance actor ownership signed age and canonical identity refuse invalid forms", async () => {
  const f = fixture();

  try {
    const valid = await saveId();
    const signed = await verifyCommandId(valid, SECRET);

    assert.ok(signed);
    const last = signed.reference.at(-1) ?? "";
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const noncanonical = signed.reference.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1];

    const cases = [
      { ...control(valid, 5, opening(1), components()), member: { user: { id: OTHER } } },
      control(valid.slice(0, -43) + "A".repeat(43), 5, opening(1), components()),
      control(await signCommandId("dungeon", "save", noncanonical, SECRET), 5, opening(1), components()),
      control(Schema.decodeUnknownSync(reply)(await (await openDungeonForm(ACTOR, opening(-1_800_001), SECRET)).json()).data?.custom_id ?? "", 5, opening(1), components()),
      control(Schema.decodeUnknownSync(reply)(await (await openDungeonForm(ACTOR, opening(1), SECRET)).json()).data?.custom_id ?? "", 5, opening(2), components()),
      { ...control(valid, 5, opening(1), components()), guild_id: undefined },
      { ...control(valid, 5, opening(1), components()), guild_id: "200000000000000002" },
    ];

    for (const input of cases) {
      const sent = await f.send(input);

      if (sent.tasks.length > 0) assert.match(await sent.result(), /invalid|expired|server/u);
      else assert.ok(sent.response.status === 403 || Schema.decodeUnknownSync(reply)(await sent.response.json()).type === 4);
    }

    const missing = await f.send({ ...command(), guild_id: undefined });
    const foreign = await f.send({ ...command(), guild_id: "200000000000000002" });

    assert.equal(missing.tasks.length, 0);
    const body = Schema.decodeUnknownSync(reply)(await missing.response.json());

    assert.equal(body.type, 4);
    assert.equal(body.data?.content, "That doesn't match the command menu. Open the menu and try again.");
    assert.equal(foreign.tasks.length, 0);
    assert.equal(foreign.response.status, 403);
    assert.equal(f.state.dbCalls, 0);
    assert.equal(f.state.fetchCalls, f.patches.length, "only private response patches run");
    assert.equal(f.stores.size, 0);
  } finally { f.close(); }
});

test("native forms use Central Time in winter and summer and accept old saved zone fields", () => {
  const duration = new Map([["duration", ["120"]]]);
  const values = new Map([["dungeon", "The Steamvault"], ["start", "2026-11-05T20:00"], ["notes", ""]]);

  assert.equal(parseDungeonForm(values, duration)?.startsAt, "2026-11-06T02:00:00Z");
  assert.equal(parseDungeonForm(values, duration)?.timeZone, "America/Chicago");
  values.set("start", "2027-07-05T20:00");
  assert.equal(parseDungeonForm(values, duration)?.startsAt, "2027-07-06T01:00:00Z");
  values.set("zone", "America/Los_Angeles");
  assert.equal(parseDungeonForm(values, duration)?.startsAt, "2027-07-06T03:00:00Z");
});

test("strict modal fields refuse repeated fields invalid duration and invalid local times", async () => {
  const f = fixture();

  try {
    const valid = await saveId();

    const tests = [
      components({ start: "2027-03-14T02:30" }), components({ start: "2027-11-07T01:30" }),
      components({ start: "2026-11-01T01:30" }), components({ start: "2026-11-01T20:00" }),
      components({ start: "2026-02-30T20:00" }), components({ start: "2026-11-05T20:00Z" }),
      components({ zone: "Unknown/Zone" }), components({ zone: "+01:00" }),
      [...components().slice(0, 3), { type: 18, component: { type: 3, custom_id: "duration", values: ["121"] } }],
      [...components().slice(0, 3), { type: 18, component: { type: 3, custom_id: "duration", values: ["60", "120"] } }],
      [...components(), { type: 18, component: { type: 4, custom_id: "dungeon", value: "Duplicate" } }],
      [...components().slice(0, 3), { type: 18, component: { type: 3, custom_id: "duration", values: ["60"] } }, { type: 18, component: { type: 3, custom_id: "duration", values: ["120"] } }],
    ];

    for (const fields of tests) {
      const sent = await f.send(control(valid, 5, opening(1), fields));

      if (sent.tasks.length > 0) assert.match(await sent.result(), /Check|future/u);
      else assert.equal(sent.response.status, 400);
      assert.equal(f.stores.size, 0);
    }
  } finally { f.close(); }
});

test("submissions recheck member access while old shared post buttons still require an officer", async () => {
  for (const loss of ["membership", "officer", "channel", "bot", "missing", "ambiguous"] as const) {
    const f = fixture();

    try {
      const preview = await f.send(command("launcher"));
      await preview.result();
      const payload = Schema.decodeUnknownSync(Schema.Struct({ components: launcherRows }))(f.patches.at(-1));
      const confirmation = payload.components[1]?.components[0];
      const postId = confirmation?.style === 1 ? confirmation.custom_id : undefined;

      assert.ok(postId);
      assert.equal(postId.length, 98);

      if (loss === "missing") f.state.lfgCount = 0;
      else if (loss === "ambiguous") f.state.lfgCount = 2;
      else f.state[loss] = false;
      const submit = await f.send(control(await saveId(), 5, opening(1), components()));

      assert.match(await submit.result(), loss === "officer" ? /^Run created/u : /membership|single #lfg/u, loss);
      const post = await f.send(control(postId));

      assert.match(await post.result(), /membership|officer|single #lfg/u, loss);
      assert.equal(f.queued.length, 0);
      assert.equal(f.stores.size, loss === "officer" ? 1 : 0);
    } finally { f.close(); }
  }
});

test("launcher preview queues one real post job and recovers a lost delivery reply", async () => {
  const f = fixture();

  try {
    const preview = await f.send(command("launcher"));

    assert.deepEqual(await preview.response.json(), { type: 5, data: { flags: 64 } });
    await preview.result();
    assert.equal(f.posts.length, 0);
    assert.equal(f.queued.length, 0);
    const payload = Schema.decodeUnknownSync(Schema.Struct({ components: launcherRows, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) }))(f.patches.at(-1));
    const confirmation = payload.components[1]?.components[0];
    const postId = confirmation?.style === 1 ? confirmation.custom_id : undefined;

    assert.deepEqual(payload.components[0]?.components[1], { type: 2, style: 5, label: "Open events", url: "https://tiger.test/events" });

    assert.ok(postId);
    assert.deepEqual(payload.allowed_mentions.parse, []);
    const foreign = await f.send({ ...control(postId), member: { user: { id: OTHER } } });

    assert.match(await foreign.result(), /invalid|expired/u);

    for (const id of [opening(1), opening(1), opening(2)]) {
      const sent = await f.send(control(postId, 3, id));

      assert.deepEqual(await sent.response.json(), { type: 5, data: { flags: 64 } });
      assert.match(await sent.result(), /queued for #lfg/u);
    }

    assert.equal(f.database.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 1);
    assert.equal(f.queued.length, 1);
    const actor = { member_id: "raid-command" };
    const jobId = `dungeon-launcher:${opening()}`;
    const job = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get(actor, { id: jobId })));

    assert.ok(job);
    const post = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Unknown }))(JSON.parse(job.payload));

    assert.equal(post.channel_id, CHANNEL);
    assert.deepEqual(post.message, await dungeonLauncherMessage(SECRET, f.env.PUBLIC_SITE_ORIGIN));
    f.state.losePost = true;
    await assert.rejects(run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(NOW))), /Synthetic lost post reply/u);
    assert.equal(f.posts.length, 1);
    const later = new Date(Date.parse(NOW) + 600_000).toISOString();
    await run(f.env, runRaidCommandMaintenance(f.env, later));
    const retry = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get(actor, { id: jobId })));

    assert.ok(retry);
    await run(f.env, processRaidCommandJob(retry, f.env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), () => new Date(later)));
    assert.equal(f.posts.length, 1, "the durable job finds the first message marker");
    assert.equal((await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get(actor, { id: jobId }))))?.state, "done");
    assert.equal((await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get(actor, { id: jobId }))))?.result_ref, `${CHANNEL}:900000000000000001`);
  } finally { f.close(); }
});


test("native form refuses missing bot thread access before saving", async () => {
  const f = fixture();

  try {
    f.state.thread = false;
    const submit = await f.send(control(await saveId(), 5, opening(1), components()));
    assert.match(await submit.result(), /permission to create and manage event threads/u);
    assert.equal(f.stores.size, 0);
    assert.equal(f.database.prepare("SELECT count(*) AS count FROM event_index").get()?.count, 0);
  } finally { f.close(); }
});

test("ready event commands and the primary entry point launch before deferred work", async () => {
  const f = fixture();

  try {
    Object.assign(f.env, { DISCORD_ACTIVITY_MODE: "ready" });
    f.state.block = true;

    const commands: readonly Parameters<ReturnType<typeof commandDispatcher>>[0]["data"][] = [
      { name: "events", options: [{ type: 1, name: "create" }] },
      { name: "events", options: [{ type: 1, name: "browse" }] },
      { name: "launch", type: 4 },
    ];

    for (const data of commands) {
      const launched = await f.send({ ...command(), data });
      assert.deepEqual(await launched.response.json(), { type: 12 });
      assert.equal(launched.tasks.length, 0);
    }

    assert.equal(f.state.dbCalls, 0);
    assert.equal(f.state.fetchCalls, 0);
    assert.equal(f.queued.length, 0);
  } finally { f.close(); }
});

test("configured mode keeps the native dungeon form and rejects foreign guilds", async () => {
  const f = fixture();

  try {
    Object.assign(f.env, { DISCORD_ACTIVITY_MODE: "configured" });
    f.state.block = true;
    const form = await f.send(control(await signCommandId("dungeon", "open", "runs", SECRET), 3, opening()));
    assert.equal(Schema.decodeUnknownSync(reply)(await form.response.json()).type, 9);
    const outside = await f.send({ ...command(), guild_id: "200000000000000002", data: { name: "events", options: [{ type: 1, name: "browse" }] } });
    assert.equal(outside.response.status, 403);
  } finally { f.close(); }
});


for (const action of ["create", "browse"] as const) {
  test(`signed events ${action} refuses missing or foreign guilds before work`, async () => {
    const f = fixture();

    try {
      Object.assign(f.env, { DISCORD_ACTIVITY_MODE: "ready" });
      f.state.block = true;
      const data = { name: "events", options: [{ type: 1 as const, name: action }] };
      const missing = await f.send({ ...command(), guild_id: undefined, data });
      const refused = Schema.decodeUnknownSync(reply)(await missing.response.json());

      assert.equal(refused.type, 4);
      assert.equal(refused.data?.flags, 64);
      assert.match(refused.data?.content ?? "", /Tiger Team server/u);
      assert.equal(missing.tasks.length, 0);
      const foreign = await f.send({ ...command(), guild_id: "200000000000000002", data });

      assert.equal(foreign.response.status, 403);
      assert.equal(foreign.tasks.length, 0);
      assert.equal(f.state.dbCalls, 0);
      assert.equal(f.state.fetchCalls, 0);
      assert.equal(f.queued.length, 0);
    } finally { f.close(); }
  });
}

for (const mode of ["disabled", "configured"] as const) {
  for (const action of ["create", "browse"] as const) {
    test(`signed events ${action} gives an immediate private website action when ${mode}`, async () => {
      const f = fixture();

      try {
        Object.assign(f.env, { DISCORD_ACTIVITY_MODE: mode });
        f.state.block = true;
        const response = await f.send({ ...command(), data: { name: "events", options: [{ type: 1, name: action }] } });
        const body = Schema.decodeUnknownSync(reply)(await response.response.json());
        const rows = Schema.decodeUnknownSync(launcherRows)(body.data?.components);

        assert.equal(body.type, 4);
        assert.equal(body.data?.flags, 64);
        assert.deepEqual(rows[0]?.components, [{ type: 2, style: 5, label: "Open guild events", url: "https://tiger.test/events" }]);
        assert.equal(response.tasks.length, 0);
        assert.equal(f.state.dbCalls, 0);
        assert.equal(f.state.fetchCalls, 0);
        assert.equal(f.queued.length, 0);
      } finally { f.close(); }
    });
  }
}

test("roster button launches the Activity in the first interaction reply", async () => {
  const f = fixture();

  try {
    Object.assign(f.env, { DISCORD_ACTIVITY_MODE: "ready", DISCORD_OFFICERS_CHANNEL_ID: CHANNEL });
    const launched = await f.send(control(await signCommandId("event", "rosters", "open", SECRET)));
    assert.deepEqual(await launched.response.json(), { type: 12 });
    assert.equal(launched.tasks.length, 0);
  } finally { f.close(); }
});
