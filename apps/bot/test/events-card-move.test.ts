import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse } from "miniflare";
import { looseStruct } from "@tiger/core/schema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodeEventInput, decodeEventInputStripped, decodeEventSnapshot, eventSnapshotSchema, roleOptions } from "../src/events-domain.ts";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const OFFICER = "400000000000000001";

const TANK = "400000000000000011";

const OLD_RAID = "300000000000000001";

const SIGNUPS = "300000000000000002";

const OPTIONAL = "300000000000000003";

const postSchema = looseStruct({ content: Schema.optional(Schema.String), allowed_mentions: Schema.optional(Schema.Struct({ parse: Schema.optional(Schema.Array(Schema.String)) })) });

type Post = (typeof postSchema.Type) & { readonly id: string; readonly channel: string };

const bundle = () => build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      contents: `
        import { EventObject as BaseEventObject } from "./events-object.ts";
        import { moveOptionalRaidCards, moveScheduledRaidCards } from "./events-raid-record.ts";
        import { enterStores } from "./stores/d1.ts";
        import { EventRaidStore } from "./stores/event-raid-store.ts";
        export class EventObject extends BaseEventObject {
          // The event as an older release saved it: no optional key.
          strip() { this.ctx.storage.sql.exec("UPDATE event_state SET snapshot = json_remove(snapshot, '$.optional')"); }
        }
        export default {
          async fetch(request, env) {
            const { action, id, ...input } = await request.json();
            if (action === "cards") return await (async () => { try { await enterStores(() => EventRaidStore.layer(env.DB), undefined, async run => { await run(moveOptionalRaidCards(env.EVENT_OBJECT, input.signups, input.optional, input.now)); await run(moveScheduledRaidCards(env.EVENT_OBJECT, input.optional, input.signups, input.now)); }); return Response.json({ ok: true }); } catch (error) { return new Response(String(error), { status: 503 }); } })();
            const object = env.EVENT_OBJECT.getByName(id);
            try {
              if (action === "create") return Response.json(await object.create(id, input.event, input.actor, input.now));
              if (action === "signup") return Response.json(await object.signup(input.actor, input.actor, input.option, input.now));
              if (action === "wake") { await object.wake(); return Response.json(await object.read()); }
              if (action === "move") return Response.json(await object.moveCard(input.channelId, input.now));
              if (action === "cancel") return Response.json(await object.transition("cancelled", input.now));
              if (action === "read") return Response.json(await object.read());
              if (action === "strip") { await object.strip(); return Response.json({ ok: true }); }
              if (action === "edit") return Response.json(await object.edit(input.event, input.version, input.now));
            } catch (error) { return new Response(String(error), { status: 503 }); }
            return new Response(null, { status: 404 });
          }
        };
      `,
    },
    bundle: true, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:workers"], write: false,
});

const bundled = bundle();

async function harness() {
  const script = (await bundled).outputFiles[0]?.text;
  assert.ok(script);
  let sequence = 0;
  const posts: Post[] = [];
  const deleted = new Set<string>();
  const threads = new Map<string, string>();
  const deletedThreads = new Set<string>();
  const control = { blockedDeletes: 0, blockDelete: false, refuseNewChannel: false, refuse: "" };
  const permissions = String([10n, 11n, 14n, 16n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

  const runtime = new Miniflare({
    workers: [{
      config: {
        name: "events-card-move-test", compatibilityDate: "2026-09-01", compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
        exports: { EventObject: { type: "durable-object", storage: "sqlite" } },
        env: {
          EVENT_OBJECT: { type: "durable-object", worker: "events-card-move-test", exportName: "EventObject" },
          DB: { type: "d1", name: "events-card-move-test" },
          FORM_SECRET: { type: "text", value: "synthetic-card-move-signing-key" },
          DISCORD_BOT_TOKEN: { type: "text", value: "synthetic-token" },
          DISCORD_GUILD_ID: { type: "text", value: GUILD },
          PUBLIC_SITE_ORIGIN: { type: "text", value: "https://events.example" },
        },
      },
      dev: { outboundService: { type: "fetcher", handler: async request => {
        const path = new URL(request.url).pathname.replace("/api/v10", "");

        if (path === "/users/@me") return MiniflareResponse.json({ id: BOT });

        if (path === `/guilds/${GUILD}/emojis`) return MiniflareResponse.json([]);

        if (path === `/guilds/${GUILD}`) return MiniflareResponse.json({ owner_id: OFFICER });

        if (path === `/guilds/${GUILD}/roles`) return MiniflareResponse.json([{ id: GUILD, name: "everyone", permissions, position: 0, managed: false }]);
        const channelPath = /^\/channels\/(\d+)$/u.exec(path)?.[1];

        if (channelPath !== undefined && request.method === "DELETE") {
          if (!threads.has(channelPath) || deletedThreads.has(channelPath)) return new MiniflareResponse(null, { status: 404 });
          deletedThreads.add(channelPath);

          return new MiniflareResponse(null, { status: 204 });
        }

        if (channelPath !== undefined && request.method === "PATCH") return MiniflareResponse.json({ id: channelPath });
        const threadMember = /^\/channels\/(\d+)\/thread-members\/\d+$/u.exec(path);

        if (threadMember !== null) return new MiniflareResponse(null, { status: 204 });
        const threadStart = /^\/channels\/(\d+)\/messages\/(\d+)\/threads$/u.exec(path);

        if (threadStart?.[1] !== undefined && threadStart[2] !== undefined) {
          threads.set(threadStart[2], threadStart[1]);

          return MiniflareResponse.json({ id: threadStart[2] });
        }

        const message = /^\/channels\/(\d+)\/messages\/(\d+)$/u.exec(path);

        if (message?.[2] !== undefined && request.method === "GET") return MiniflareResponse.json(threads.has(message[2]) ? { id: message[2], thread: { id: message[2] } } : { id: message[2] });

        if (message?.[2] !== undefined && request.method === "DELETE") {
          if (control.blockDelete) {
            control.blockedDeletes++;

            return new MiniflareResponse(null, { status: 403 });
          }

          if (deleted.has(message[2])) return new MiniflareResponse(null, { status: 404 });
          deleted.add(message[2]);

          return new MiniflareResponse(null, { status: 204 });
        }

        if (message?.[2] !== undefined && request.method === "PATCH") return MiniflareResponse.json({ id: message[2] });
        const messages = /^\/channels\/(\d+)\/messages$/u.exec(path)?.[1];

        if (messages !== undefined && request.method === "GET") return MiniflareResponse.json(posts.filter(post => post.channel === messages));

        if (messages !== undefined && request.method === "POST") {
          if (control.refuseNewChannel && messages === SIGNUPS || control.refuse === messages) return new MiniflareResponse(null, { status: 403 });
          const id = String(900000000000000000n + BigInt(++sequence));

          posts.push({ id, channel: messages, ...Schema.decodeUnknownSync(postSchema)(await request.json()) });

          return MiniflareResponse.json({ id });
        }

        return new MiniflareResponse(null, { status: 404 });
      } } },
    }],
  });

  const database = await runtime.getD1Database("DB");

  await database.exec([
    "CREATE TABLE event_index (id TEXT PRIMARY KEY, channel_id TEXT, starts_at TEXT, status TEXT, created_at TEXT, ends_at TEXT, publish_at TEXT, indexed_version INTEGER, work_due_at INTEGER)",
    "CREATE TABLE members (id TEXT PRIMARY KEY, display_name TEXT, rank TEXT, crew TEXT, left_at TEXT)",
    "CREATE TABLE event_calendar_sync (event_id TEXT)",
    "CREATE TABLE event_series (id TEXT PRIMARY KEY, status TEXT, input_json TEXT, updated_at TEXT)",
    "CREATE TABLE qm_seasons (id INTEGER PRIMARY KEY, status TEXT)",
    "CREATE TABLE raids (id INTEGER PRIMARY KEY AUTOINCREMENT, starts_at TEXT, ends_at TEXT, instance TEXT, title TEXT, size INTEGER, is_optional INTEGER, status TEXT, event_id TEXT UNIQUE, event_version INTEGER, event_moved_at TEXT, cancelled_at TEXT, cancel_reason TEXT, held_until TEXT, signup_closes_at TEXT, season_id INTEGER, discord_msg TEXT, discord_thread TEXT, roster_discord_message TEXT, cancelled_by TEXT)",
    "CREATE TABLE signups (raid_id INTEGER, member_id TEXT, character_id INTEGER, state TEXT, updated_at TEXT, event_place TEXT, roster_omitted_at TEXT, event_decision_seq INTEGER, PRIMARY KEY (raid_id, member_id))",
    "CREATE TABLE characters (id INTEGER PRIMARY KEY, member_id TEXT, first_name TEXT, last_name TEXT, class TEXT, role TEXT, is_main INTEGER, archived_at TEXT)",
    "CREATE TABLE raid_roster_proposals (id TEXT, raid_id INTEGER, status TEXT, confirmed_at TEXT)",
    "CREATE TABLE raid_roster_proposal_members (proposal_id TEXT, member_id TEXT, seat_kind TEXT, seat_order INTEGER, character_id INTEGER, role TEXT, expected_state TEXT)",
    "CREATE TABLE absences (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT, from_date TEXT, to_date TEXT, created_at TEXT)",
    "CREATE TABLE raid_away_decisions (raid_id INTEGER, member_id TEXT, decided_at TEXT, PRIMARY KEY (raid_id, member_id))",
    "CREATE TABLE raid_member_responses (raid_id INTEGER, member_id TEXT, state TEXT, decision_seq INTEGER, source TEXT, updated_at TEXT, PRIMARY KEY (raid_id, member_id))",
    "CREATE TABLE attendance (raid_id INTEGER, member_id TEXT)",
  ].join(";\n"));

  await database.prepare("INSERT INTO members (id, display_name, rank) VALUES (?, 'Tank', 'raider')").bind(TANK).run();
  await database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, role, is_main) VALUES (1, ?, 'Tank', 'Main', 'warrior', 'tank', 1)").bind(TANK).run();
  await database.prepare("INSERT INTO raid_roster_proposals VALUES ('roster', 1, 'confirmed', ?)").bind(new Date().toISOString()).run();
  await database.prepare("INSERT INTO raid_roster_proposal_members VALUES ('roster', ?, 'main', 1, 1, 'tank', 'in')").bind(TANK).run();
  await database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place, roster_omitted_at) VALUES (1, ?, 1, 'in', ?, NULL, NULL)").bind(TANK, new Date().toISOString()).run();
  const id = "abcdef0123456789";
  const now = new Date().toISOString();

  const input = decodeEventInput({
    kind: "raid", title: "Barrow Dens", startsAt: new Date(Date.now() + 86_400_000).toISOString(), endsAt: new Date(Date.now() + 93_600_000).toISOString(), timeZone: "America/Chicago",
    channelId: OLD_RAID, capacity: 10, status: "published", options: roleOptions({ tank: 2, healer: 3, dps: 5 }), createThread: true, reminderMinutes: [], repeat: null,
  });

  const call = async (action: string, extra: { readonly event?: unknown; readonly actor?: string; readonly option?: string; readonly channelId?: string; readonly id?: string; readonly version?: number; readonly signups?: string; readonly optional?: string } = {}) => {
    const response = await runtime.dispatchFetch("http://events.local", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, now, action, ...extra }) });
    const text = await response.text();

    return { status: response.status, body: response.status === 200 ? Schema.decodeUnknownSync(Schema.Json)(JSON.parse(text)) : text };
  };

  const read = async () => decodeEventSnapshot((await call("read")).body);
  const raidRow = async () => (await database.prepare("SELECT id, event_id, status FROM raids").all()).results;
  const indexChannel = async () => (await database.prepare("SELECT channel_id FROM event_index WHERE id = ?").bind(id).first<{ channel_id: string }>())?.channel_id;


  return { runtime, database, posts, deleted, threads, deletedThreads, control, input, call, read, raidRow, indexChannel, id, now };
}

describe("card move", { concurrency: 4 }, () => {
test("the card of an official raid moves to another channel with its event, signups and record, once", async () => {
  const { runtime, posts, deleted, threads, deletedThreads, control, input, call, read, raidRow, indexChannel } = await harness();

  try {
    await call("create", { event: input, actor: OFFICER });
    await call("signup", { actor: TANK, option: "tank" });
    await call("wake");
    const first = posts.filter(post => post.channel === OLD_RAID);
    const oldCard = first[0]?.id;

    assert.equal(first.length, 1, "the first card is in the old channel");
    assert.ok(oldCard);
    assert.equal(first[0]?.allowed_mentions?.parse?.includes("everyone"), true, "a new raid card pings @here once");
    const oldThread = [...threads].find(([, parent]) => parent === OLD_RAID)?.[0];

    assert.equal(oldThread, oldCard, "the old card has its thread");
    const before = await read();
    const recordBefore = await raidRow();

    assert.equal(before.channelId, OLD_RAID);
    assert.equal((await indexChannel()), OLD_RAID);

    control.refuseNewChannel = true;
    assert.equal((await call("move", { channelId: SIGNUPS })).status, 503, "a post that Discord refuses fails the move for now");
    assert.equal(deleted.has(oldCard), false, "the old card stays until the new card is in the channel");
    assert.equal((await read()).channelId, SIGNUPS, "the state is saved before Discord is called");
    control.refuseNewChannel = false;

    const moved = await call("move", { channelId: SIGNUPS });

    assert.equal(moved.status, 200);
    const after = await read();
    const inNew = posts.filter(post => post.channel === SIGNUPS);

    assert.equal(after.channelId, SIGNUPS);
    assert.equal(after.id, before.id, "the same event");
    assert.deepEqual(after.attendees, before.attendees, "the same signups");
    assert.equal(after.cardPosted, true);
    assert.equal(inNew.length, 1, "one card in #raid-signups");
    assert.notEqual(inNew[0]?.allowed_mentions?.parse?.includes("everyone"), true, "the moved card does not ping @here");
    assert.equal(deleted.has(oldCard), true, "the old card is deleted");
    assert.equal(deletedThreads.has(oldThread), true, "the old thread is deleted");
    assert.equal([...threads].some(([, parent]) => parent === SIGNUPS), true, "the new card has its thread");
    assert.equal(await indexChannel(), SIGNUPS, "the index follows");
    assert.deepEqual(await raidRow(), recordBefore, "the raid record stays the same");

    const postsAfterMove = posts.length;
    const threadsAfterMove = threads.size;

    assert.equal((await call("move", { channelId: SIGNUPS })).status, 200);
    await call("wake");
    assert.equal(posts.length, postsAfterMove, "a second move posts nothing");
    assert.equal(threads.size, threadsAfterMove, "a second move opens no thread");
    assert.equal((await read()).version, after.version, "a second move changes nothing");

    await call("cancel");
    const cancelled = await call("move", { channelId: OLD_RAID });

    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(cancelled.body).error.includes("published official raid"), true);
    assert.equal((await read()).channelId, SIGNUPS);

    const heldId = "abcdef0123456780";
    const heldChannel = async () => decodeEventSnapshot((await call("read", { id: heldId })).body).channelId;
    const sent = posts.length;
    const postAt = new Date(Date.now() + 4_000).toISOString();

    assert.equal((await call("create", { id: heldId, event: { ...input, optional: true, publishAt: postAt }, actor: OFFICER })).status, 200);
    assert.equal((await call("move", { id: heldId, channelId: SIGNUPS })).status, 200, "a held raid moves");
    assert.equal(await heldChannel(), SIGNUPS);
    assert.equal(posts.length, sent, "a held raid posts nothing");
    await new Promise(resolve => setTimeout(resolve, 4_300));
    await call("wake", { id: heldId });
    const heldPosts = posts.slice(sent);

    assert.deepEqual(heldPosts.map(post => post.channel), [SIGNUPS], "the first card is posted in the new channel only");
    assert.equal(heldPosts[0]?.allowed_mentions?.parse?.includes("everyone"), true, "the first card pings @here");
  } finally {
    await runtime.dispose();
  }
});

async function oldEvent(flag: 0 | 1, channel: string) {
  const h = await harness();

  try {
    await h.call("create", { event: { ...h.input, channelId: channel, title: "Barrow Deeps (Optional After Hyjal Raid)" }, actor: OFFICER });
    await h.call("wake");
    const answer = await h.call("signup", { actor: TANK, option: "tank" });

    assert.ok(Option.isSome(Schema.decodeUnknownOption(Schema.Struct({ event: eventSnapshotSchema }))(answer.body)), JSON.stringify(answer.body));
    await h.call("wake");
    await h.database.prepare("UPDATE raids SET is_optional = ?").bind(flag).run();
    assert.equal((await h.call("strip")).status, 200);

    return h;
  } catch (error) {
    await h.runtime.dispose();
    throw error;
  }
}

const liveCards = (posts: readonly Post[], deleted: ReadonlySet<string>, channel: string) => posts.filter(post => post.channel === channel && !deleted.has(post.id));

const pings = (posts: readonly Post[]) => posts.filter(post => post.allowed_mentions?.parse?.includes("everyone") === true).length;

for (const [flag, start] of [[1, SIGNUPS], [1, OPTIONAL], [0, SIGNUPS], [0, OPTIONAL]] as const) {
  test(`an old saved event keeps the raid record flag ${flag} through a refresh, and its card ends in the right channel once (card in ${start === SIGNUPS ? "#raid-signups" : "#optional-raids"})`, async () => {
    const h = await oldEvent(flag, start);

    try {
      const record = await h.raidRow();
      const target = flag === 1 ? OPTIONAL : SIGNUPS;
      const flagNow = async () => (await h.database.prepare("SELECT is_optional AS flag FROM raids").first<{ flag: number }>())?.flag;
      const signups = async () => (await h.database.prepare("SELECT member_id, state FROM signups").all()).results;

      const before = await signups();

      await h.call("wake");
      await h.call("wake");
      assert.equal(await flagNow(), flag, "the refresh does not change the flag of the record");
      assert.equal((await h.read()).optional, flag === 1, "the event reads the flag of the record");

      const run = await h.call("cards", { signups: SIGNUPS, optional: OPTIONAL });

      assert.equal(run.status, 200, String(run.body));
      const posted = h.posts.length;

      await h.call("cards", { signups: SIGNUPS, optional: OPTIONAL });
      await h.call("wake");
      assert.equal(h.posts.length, posted, "repeated maintenance posts nothing");
      assert.equal((await h.read()).channelId, target);
      assert.equal(await h.indexChannel(), target);
      assert.equal(await flagNow(), flag);
      assert.deepEqual(await h.raidRow(), record, "the raid record is the same row");
      assert.deepEqual(await signups(), before, "the signups survive");
      assert.equal(liveCards(h.posts, h.deleted, target).length, 1, "one card in the right channel");
      assert.equal(liveCards(h.posts, h.deleted, target === SIGNUPS ? OPTIONAL : SIGNUPS).length, 0, "no card in the other channel");
      assert.equal(pings(h.posts), 1, "the first post pinged once and no move pinged again");
    } finally {
      await h.runtime.dispose();
    }
  });
}

test("a move that Discord refuses ends with one card when the next maintenance run finishes it", async () => {
  const h = await oldEvent(1, SIGNUPS);

  try {
    h.control.refuse = OPTIONAL;
    await h.call("wake");
    assert.equal((await h.call("cards", { signups: SIGNUPS, optional: OPTIONAL })).status, 200, "a refused move is logged, not thrown");
    assert.equal(liveCards(h.posts, h.deleted, SIGNUPS).length, 1, "the old card stays while the new channel refuses");
    h.control.refuse = "";
    await h.call("cards", { signups: SIGNUPS, optional: OPTIONAL });
    await h.call("cards", { signups: SIGNUPS, optional: OPTIONAL });
    await h.call("wake");
    assert.equal(liveCards(h.posts, h.deleted, OPTIONAL).length, 1);
    assert.equal(liveCards(h.posts, h.deleted, SIGNUPS).length, 0);
    assert.equal(pings(h.posts), 1);
    assert.equal((await h.database.prepare("SELECT is_optional AS flag FROM raids").first<{ flag: number }>())?.flag, 1);
    assert.equal((await h.database.prepare("SELECT COUNT(*) AS n FROM raids").first<{ n: number }>())?.n, 1);
  } finally {
    await h.runtime.dispose();
  }
});

test("an officer toggle on or off still changes the flag of the record of an old event", async () => {
  const h = await oldEvent(1, OPTIONAL);

  try {
    const flagNow = async () => (await h.database.prepare("SELECT is_optional AS flag FROM raids").first<{ flag: number }>())?.flag;

    const toggle = async (optional: boolean) => {
      const event = await h.read();

      return (await h.call("edit", { event: decodeEventInputStripped({ ...event, optional }), version: event.version })).status;
    };

    assert.equal(await toggle(false), 200);
    assert.equal(await flagNow(), 0, "off");
    assert.equal(await toggle(true), 200);
    assert.equal(await flagNow(), 1, "on");
  } finally {
    await h.runtime.dispose();
  }
});

test("a forbidden old card deletion does not block the new card or repeat on wake", async () => {
  const h = await harness();

  try {
    await h.call("create", { event: h.input, actor: OFFICER });
    await h.call("wake");
    h.control.blockDelete = true;
    assert.equal((await h.call("move", { channelId: SIGNUPS })).status, 200);
    assert.equal((await h.call("wake")).status, 200);
    assert.equal(h.control.blockedDeletes, 1);
    assert.equal(liveCards(h.posts, h.deleted, SIGNUPS).length, 1);
  } finally {
    await h.runtime.dispose();
  }
});
});
