import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { WELCOME_TITLE } from "../src/welcome.ts";
import { runWelcomeBoard, WELCOME_BOARD_KEY, type WelcomeBoardEnv } from "../src/welcome-board.ts";
import { run, type WithDb } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const APP = "100000000000000001";

const CHANNEL = "500000000000000001";

const T = (minute: number) => `2026-10-04T12:${String(minute).padStart(2, "0")}:00.000Z`;

const bodySchema = Schema.Struct({
  content: Schema.optional(Schema.String),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ title: Schema.optional(Schema.String) }))),
  components: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.Finite }))),
  allowed_mentions: Schema.optional(Schema.Struct({ parse: Schema.Array(Schema.String) })),
  nonce: Schema.optional(Schema.String),
  enforce_nonce: Schema.optional(Schema.Boolean),
});

const decodeBody = Schema.decodeUnknownSync(bodySchema);

const decodeString = Schema.decodeUnknownSync(Schema.String);

type Body = typeof bodySchema.Type;

interface FakeMessage {
  readonly id: string;
  readonly channel_id?: string;
  readonly pinned?: boolean;
  readonly nonce?: string;
  readonly author?: { readonly id: string; readonly bot: boolean };
  readonly embeds?: readonly { readonly title?: string | undefined }[];
}

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: Body | null;
}

interface FakeDiscord {
  readonly calls: Call[];
  readonly transport: typeof fetch;
  readonly messages: FakeMessage[];
  fail(method: string, status: number): void;
  failPath(fragment: string, status: number): void;
}

function fakeDiscord(messages: FakeMessage[] = []): FakeDiscord {
  const calls: Call[] = [];
  const failures = new Map<string, number>();
  const pathFailures = new Map<string, number>();
  let next = 200;

  const transport: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const path = String(input).replace("https://discord.com/api/v10", "");
    const body = init?.body === undefined || init.body === null ? null : decodeBody(JSON.parse(String(init.body)));

    calls.push({ method, path, body });
    const failure = failures.get(method);

    if (failure !== undefined) {
      failures.delete(method);

      return Response.json({ message: "failed" }, { status: failure });
    }

    for (const [fragment, status] of pathFailures) {
      if (path.includes(fragment)) {
        pathFailures.delete(fragment);

        return Response.json({ message: "failed" }, { status });
      }
    }

    if (method === "GET" && path.endsWith("/emojis")) return Response.json(CHARACTER_CLASSES.map((slug, index) => ({ id: `90000000000000000${index}`, name: `tt_${slug}` })));

    if (method === "GET" && path.includes("/messages/pins")) return Response.json({ items: messages.flatMap(message => message.pinned === true ? [{ message }] : []) });

    if (method === "GET" && path.includes("/messages?")) return Response.json(messages);

    if (method === "POST") {
      next += 1;
      const message: FakeMessage = { id: String(next), channel_id: CHANNEL, author: { id: APP, bot: true }, embeds: body?.embeds ?? [], nonce: body?.nonce ?? "", pinned: false };

      messages.push(message);

      return Response.json(message);
    }

    if (method === "PATCH") return Response.json({ id: path.split("/").at(-1) });

    return new Response(null, { status: 204 });
  };

  return {
    calls,
    transport,
    messages,
    fail(method, status) { failures.set(method, status); },
    failPath(fragment, status) { pathFailures.set(fragment, status); },
  };
}

function setup() {
  const opened = openMigratedDatabase();

  opened.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, crew) VALUES ('m1', 'One', 'raider', '[]', '2026-01-01T00:00:00Z', 'onyx')").run();
  opened.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('m1', 'Tom', 'Tank', 'warrior', 'protection', 'tank', 1)").run();

  const env: WithDb<WelcomeBoardEnv> = { DB: opened.d1, DISCORD_BOT_TOKEN: "t", DISCORD_GUILD_ID: "200000000000000001", DISCORD_APPLICATION_ID: APP, DISCORD_APPLY_CHANNEL_ID: CHANNEL, PUBLIC_SITE_ORIGIN: "https://tiger.example" };
  const state = () => JSON.parse(String(opened.database.prepare("SELECT value FROM settings WHERE key = ?").get(WELCOME_BOARD_KEY)?.["value"] ?? "null"));

  return { ...opened, env, state };
}

const writes = (fake: FakeDiscord) => fake.calls.filter(call => call.method === "POST" || call.method === "PATCH" || call.method === "DELETE").map(call => `${call.method} ${call.path}`);

const welcome = (id: string, pinned: boolean, nonce?: string): FakeMessage => nonce === undefined
  ? { id, channel_id: CHANNEL, pinned, author: { id: APP, bot: true }, embeds: [{ title: WELCOME_TITLE }] }
  : { id, channel_id: CHANNEL, pinned, nonce, author: { id: APP, bot: true }, embeds: [{ title: WELCOME_TITLE }] };

test("an existing bot welcome is adopted by title, edited once with the board and its embed, and pinned", async () => {
  const { database, env, state } = setup();
  const fake = fakeDiscord([{ id: "1", author: { id: "999", bot: false }, embeds: [{ title: WELCOME_TITLE }] }, welcome("42", false)]);

  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(writes(fake), [`PATCH /channels/${CHANNEL}/messages/42`]);
  const edit = fake.calls.find(call => call.method === "PATCH");

  assert.match(String(edit?.body?.content), /^\*\*The team\*\*\n\*\*Onyx\*\* · 1\/20\nTanks: <:tt_warrior:900000000000000000> ▢ 1\/2\n/u);
  assert.ok((edit?.body?.embeds?.length ?? 0) > 0 && (edit?.body?.components?.length ?? 0) > 0, "the welcome embed and buttons stay");
  assert.deepEqual(edit?.body?.allowed_mentions, { parse: [] });
  assert.ok(fake.calls.some(call => call.method === "PUT" && call.path === `/channels/${CHANNEL}/messages/pins/42`), "pinned with the current pin route");
  assert.equal(state().message_id, "42");
  assert.equal(state().pin_pending, false);
  assert.equal(state().updated_at, T(0));

  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(writes(fake).length, 1, "an unchanged board makes no POST or PATCH");
  assert.equal(state().updated_at, T(0), "the footer time is the last content change");
  database.close();
});

test("with no welcome, the board is created once with a nonce, stored, and pinned; later runs only edit it", async () => {
  const { database, env, state } = setup();
  const fake = fakeDiscord();

  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(writes(fake), [`POST /channels/${CHANNEL}/messages`]);
  const post = fake.calls.find(call => call.method === "POST");

  assert.equal(post?.body?.enforce_nonce, true);
  assert.ok((post?.body?.nonce ?? "").length > 0, "a stable creation nonce");
  assert.ok(String(post?.body?.content).includes("**Amber** · 0/20\nTanks: ▢ ▢ 0/2"));
  assert.ok(String(post?.body?.content).includes("Looking for: Tanks, Healers, Melee, Ranged"));
  assert.equal(state().message_id, "201");
  assert.equal(state().creation, null);
  assert.ok(fake.calls.some(call => call.method === "PUT" && call.path.endsWith("/pins/201")));

  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(writes(fake).length, 1);
  database.prepare("UPDATE characters SET first_name = 'Tim'").run();
  await run(env, runWelcomeBoard(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(writes(fake).slice(1), [`PATCH /channels/${CHANNEL}/messages/201`], "a name change edits the stored message");
  database.prepare("UPDATE members SET crew = 'amber'").run();
  await run(env, runWelcomeBoard(env, T(15), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(writes(fake).length, 3, "a move to the other crew edits it again");
  assert.ok(String(fake.calls.filter(call => call.method === "PATCH").at(-1)?.body?.content).includes("**Amber** · 1/20\nTanks: <:tt_warrior:900000000000000000> ▢ 1/2"));
  database.close();
});

test("a lost creation answer is recovered from history before any further POST, without a duplicate", async () => {
  const { database, env, state } = setup();
  const fake = fakeDiscord();

  fake.fail("POST", 500);
  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(state().message_id, null);
  assert.ok(state().creation !== null, "the pending creation is persisted before the POST");
  fake.messages.push(welcome("77", false, decodeString(state().creation.nonce)));

  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.calls.filter(call => call.method === "POST").length, 1, "no second POST");
  assert.equal(state().message_id, "77");
  assert.equal(state().creation, null);
  assert.deepEqual(writes(fake).slice(1), [`PATCH /channels/${CHANNEL}/messages/77`]);
  database.close();
});

test("a failed pin retries only the pin on the next run", async () => {
  const { database, env, state } = setup();
  const fake = fakeDiscord([welcome("42", false)]);

  fake.fail("PUT", 403);
  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(state().pin_pending, true);
  assert.equal(state().fingerprint !== null, true, "the content edit succeeded");
  const before = fake.calls.length;

  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(fake.calls.slice(before).filter(call => call.method !== "GET").map(call => call.method), ["PUT"]);
  assert.equal(state().pin_pending, false);
  database.close();
});

test("a deleted message (404) keeps the stored id and is never reposted; a failed edit keeps the last fingerprint for a retry", async () => {
  const { database, env, state } = setup();
  const fake = fakeDiscord([welcome("42", true)]);

  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  const fingerprint = state().fingerprint;

  database.prepare("UPDATE characters SET first_name = 'Tim'").run();
  fake.fail("PATCH", 500);
  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(state().fingerprint, fingerprint, "a failed edit keeps the last successful fingerprint");
  await run(env, runWelcomeBoard(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.notEqual(state().fingerprint, fingerprint, "the next run retries the edit");

  database.prepare("UPDATE characters SET first_name = 'Tam'").run();
  fake.fail("PATCH", 404);
  await run(env, runWelcomeBoard(env, T(15), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(state().message_id, "42");
  assert.equal(fake.calls.filter(call => call.method === "POST").length, 0, "maintenance never creates a replacement");
  database.close();
});

test("two runs at the same scheduled time, or inside one run's lease, make at most one content write", async () => {
  const { database, env } = setup();
  const fake = fakeDiscord([welcome("42", true)]);

  await Promise.all([run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()))), run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()))), run(env, runWelcomeBoard(env, T(1), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())))]);
  assert.equal(writes(fake).length, 1);
  database.close();
});

test("a wrong channel in the stored state, or more than one bot welcome, stops without a write", async () => {
  const { database, env } = setup();
  const fake = fakeDiscord([welcome("1", true), welcome("2", false)]);

  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(writes(fake), [], "ambiguous discovery creates nothing");

  database.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run(WELCOME_BOARD_KEY, JSON.stringify({ channel_id: "other", message_id: "9" }), T(0));
  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.deepEqual(writes(fake), []);
  database.close();
});

test("recovery stops without reposting when pins or history lookup fails", async () => {
  const { database, env, state } = setup();
  const fake = fakeDiscord();

  fake.fail("POST", 500);
  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(state().message_id, null);
  assert.ok(state().creation !== null);

  fake.failPath("/messages/pins", 500);
  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.calls.filter(call => call.method === "POST").length, 1, "pins failure during recovery must not trigger a second POST");
  assert.equal(state().message_id, null);
  assert.ok(state().creation !== null);

  fake.failPath("/messages?", 500);
  await run(env, runWelcomeBoard(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(fake.calls.filter(call => call.method === "POST").length, 1, "history failure during recovery must not trigger a second POST");
  assert.equal(state().message_id, null);
  assert.ok(state().creation !== null);
  database.close();
});

test("recovery stops without adopting or reposting when multiple ambiguous welcomes exist", async () => {
  const { database, env, state } = setup();
  const fake = fakeDiscord();

  fake.fail("POST", 500);
  await run(env, runWelcomeBoard(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  const nonce = decodeString(state().creation.nonce);

  fake.messages.push(welcome("77", false), welcome("78", false));
  await run(env, runWelcomeBoard(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(writes(fake).length, 1, "multiple non-matching welcomes during recovery must not silently adopt or repost");
  assert.equal(state().message_id, null);
  assert.ok(state().creation !== null);

  fake.messages.length = 0;
  fake.messages.push(welcome("81", false, nonce), welcome("82", false, nonce));
  await run(env, runWelcomeBoard(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit())));
  assert.equal(writes(fake).length, 1, "multiple nonce-matching welcomes during recovery must not silently adopt or repost");
  assert.equal(state().message_id, null);
  assert.ok(state().creation !== null);
  database.close();
});
