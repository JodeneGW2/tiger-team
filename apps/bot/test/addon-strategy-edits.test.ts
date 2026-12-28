import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { makeBossStrategy, strategyToEditText, withConsumableIds, type StrategyBody } from "@tiger/core/boss-strategy";
import * as Effect from "effect/Effect";
import type { RawEvent } from "../src/domain/addon-sync.ts";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { strategyEditEventSchema, StrategyStore } from "../src/stores/strategy-store.ts";
import { INSTALL_ONE, openFixture, RAID_START, UPLOAD } from "./core/addon-fixture.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { processStrategyEdits } from "../src/addon-strategy-edits.ts";
import { run, runPreparedAddon } from "./run-effect.ts";
import { rejectingDb } from "./d1-fault-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-05T18:00:00.000Z";

const FORUM = "840000000000000001";

const THREAD = "820000000000000001";

const OTHER_THREAD = "820000000000000002";

const BOT_ID = "700000000000000001";

const body = {
  summary: "Kill adds first.",
  phases: [{ name: "Phase 1", lines: ["{skull} tanks the boss."] }],
  cooldowns: [{ when: "Pull", player: "Brindle", ability: "Heroism" }],
  pull_check: { buffs: ["Fortitude"], consumables: [], resistances: [{ school: "fire", min: 120 }], min_durability_pct: 80 },
} satisfies StrategyBody;

const EDIT_TEXT = "SUMMARY: Kill the adds, then the boss.\n## Phase 1\n- {skull} tanks the boss.\n- Melee stay out of the fire.\nCD: Pull | Brindle | Heroism | on the pull\nBUFF: Fortitude\nRESIST: fire 150\nDURABILITY: 80";

type Json = Schema.Json;

const buttonRows = Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Unknown) }));

let marker = 0;

function discord() {
  const posts: { readonly id: string; readonly path: string; readonly body: Record<string, Json>; readonly authorId: string }[] = [];
  const reads: string[] = [];
  const fail = { get: false, post: false, lostReply: false, status: 500 };

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";

    if (method === "GET") {
      reads.push(url.pathname + url.search);

      if (fail.get) return new Response("{}", { status: fail.status });
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "25");
      const matching = posts.filter(post => post.path === url.pathname && (after === null || BigInt(post.id) > BigInt(after)));
      const page = after === null ? matching.slice(-limit).reverse() : matching.slice(0, limit).reverse();

      return Response.json(page.map(post => ({ id: post.id, channel_id: url.pathname.split("/").at(-2), author: { id: post.authorId }, content: post.body["content"] })));
    }

    if (fail.post && !fail.lostReply) return new Response("{}", { status: fail.status, headers: fail.status === 429 ? { "retry-after": "20" } : {} });
    const id = `92000000000000${String(++marker).padStart(4, "0")}`;
    posts.push({ id, path: url.pathname, body: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(String(init?.body ?? "{}"))), authorId: BOT_ID });

    if (fail.lostReply) return new Response("{}", { status: fail.status });

    return Response.json({ id });
  };

  return { transport, posts, reads, fail };
}

async function fixture() {
  const f = await openFixture();
  const d = discord();
  const env = { DB: f.d1, JOBS: { async send() {} }, DISCORD_BOT_TOKEN: "token", DISCORD_APPLICATION_ID: BOT_ID, DISCORD_GUILD_ID: "830000000000000001", FORM_SECRET: "secret" };

  await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: FORUM }, "gm", NOW)));
  f.database.prepare("UPDATE members SET duties = '[\"raid_lead\"]' WHERE id = 'officer'").run();

  async function live(boss = "Kael'thas", thread = THREAD): Promise<number> {
    const made = makeBossStrategy(boss, body);

    assert.ok(made.ok, made.ok ? "" : made.error);
    const draft = await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: made.strategy, threadId: thread, draftedBy: "gm", now: NOW })));

    assert.equal(await run(f.d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, "gm", NOW, draft.strategy))), "done");

    return draft.id;
  }

  const editEvent = (seq: number, id: number, fields: Record<string, AddonJson> = {}): RawEvent => ({ seq, kind: "strategy_edit", at: RAID_START + seq, night: "wednesday", boss_key: "kael'thas", strategy_id: id, text: EDIT_TEXT, ...fields });

  const devices = new Map<string, Awaited<ReturnType<typeof f.device>>>();

  async function sync(member: string, events: readonly RawEvent[], at = UPLOAD) {
    const device = devices.get(member) ?? await f.device(member);

    devices.set(member, device);
    const stored = await f.data.storeEvents(device, `install-${member}-0123456789`, events, at);

    await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, at));

    return { device, stored };
  }

  const outcomes = () => f.rows("SELECT event_id, outcome, reason, detail, strategy_id FROM addon_strategy_edits ORDER BY event_id");
  const drafts = () => f.rows("SELECT id, boss_key, status, thread_id, message_id, drafted_by, content FROM boss_strategies WHERE status = 'draft' ORDER BY id");

  return { f, d, env, live, editEvent, sync, outcomes, drafts };
}

const decodeStrategyEdit = Schema.decodeUnknownOption(strategyEditEventSchema);

test("the event schema takes the night that the addon sends, the boss key, the strategy ID and the text, and nothing else of a kind", () => {
  const good = { kind: "strategy_edit", night: "wednesday", boss_key: "kael'thas", strategy_id: 7, text: EDIT_TEXT };

  assert.equal(Option.isSome(decodeStrategyEdit(good)), true);

  for (const bad of [{ ...good, night: "" }, { ...good, boss_key: "" }, { ...good, strategy_id: 0 }, { ...good, strategy_id: 1.5 }, { ...good, text: "" }, { ...good, text: "x".repeat(4_001) }, { ...good, text: 5 }]) {
    assert.equal(Option.isSome(decodeStrategyEdit(bad)), false);
  }
});

test("an edit from a raid lead becomes a new draft in the post of the strategy, and the live strategy stays live", async t => {
  const { f, d, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  f.database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('p1', 1, 'officer', 'confirmed', ?, ?, 'officer', ?)").run(NOW, NOW, NOW);
  f.database.prepare("UPDATE boss_strategies SET raid_id = 1, roster_proposal_id = 'p1', roster_ref = '0123456789ab' WHERE id = ?").run(base);
  const { stored } = await sync("officer", [editEvent(1, base)]);

  assert.equal(stored.stored, 1);
  const [draft] = drafts();

  assert.ok(draft);
  assert.deepEqual([draft["boss_key"], draft["thread_id"], draft["drafted_by"]], ["kael'thas", THREAD, "officer"]);
  assert.ok(Number(draft["id"]) > base);
  assert.notEqual(draft["message_id"], null);
  const record = await run(f.d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(Number(draft["id"]))));

  assert.deepEqual([record?.raid_id, record?.roster_proposal_id, record?.roster_ref], [1, "p1", "0123456789ab"]);
  assert.equal(record?.strategy.boss, "Kael'thas");
  assert.equal(strategyToEditText(record?.strategy ?? assert.fail("no draft")), EDIT_TEXT);
  assert.equal(record?.status, "draft");
  assert.equal(d.posts.length, 1);
  assert.equal(d.posts[0]?.path, `/api/v10/channels/${THREAD}/messages`);
  assert.match(String(d.posts[0]?.body["content"]), /Made from an edit in the raid by <@officer>/u);
  assert.equal(Schema.decodeUnknownSync(buttonRows)(d.posts[0]?.body["components"])[0]?.components.length, 3);
  assert.deepEqual(d.posts[0]?.body["allowed_mentions"], { parse: [] });
  assert.equal((await run(f.d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(base))))?.status, "live");
  assert.deepEqual(outcomes().map(row => [row["outcome"], row["reason"], row["strategy_id"]]), [["drafted", "", draft["id"]]]);
});

test("an edit from the game has the full names that the export gave it, and the draft keeps first names", async t => {
  const { f, live, editEvent, sync, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const text = "SUMMARY: Oak Warden leads.\n## Phase 1\n- Stand In: tank {skull}.\n- Unknown Person: wait.\nCD: Pull | Oak Warden | Heroism";

  await sync("officer", [editEvent(1, base, { text })]);
  const [draft] = drafts();
  const record = await run(f.d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(Number(draft?.["id"]))));

  assert.equal(record?.strategy.summary, "Oak leads.");
  assert.deepEqual(record?.strategy.phases[0]?.lines, ["Stand: tank {skull}.", "Unknown Person: wait."]);
  assert.equal(record?.strategy.cooldowns[0]?.player, "Oak");
});

test("the night that the addon sends does not matter, because a plan holds for every raid", async t => {
  const { f, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();

  await sync("officer", [editEvent(1, base, { night: "sunday" })]);
  assert.equal(drafts().length, 1);
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted"]);
});

test("a resend of the same event, or a second sync, makes no second draft and no second post", async t => {
  const { f, d, live, editEvent, sync, outcomes, drafts, env } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const first = await sync("officer", [editEvent(1, base)]);

  assert.equal((await sync("officer", [editEvent(1, base)])).stored.stored, 0);
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), first.device, UPLOAD));
  assert.equal(drafts().length, 1);
  assert.equal(d.posts.length, 1);
  assert.equal(outcomes().length, 1);
});

test("the GM may draft too, and an officer without the Raid Lead duty is refused with a reason and no post", async t => {
  const { f, d, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();

  await sync("gm", [editEvent(1, base)]);
  assert.equal(drafts().length, 1);
  assert.equal(d.posts.length, 1);
  await sync("standin", [editEvent(1, base)]);
  assert.equal(drafts().length, 1, "no second draft");
  assert.equal(d.posts.length, 1, "no second post");
  assert.deepEqual(outcomes().map(row => [row["outcome"], row["reason"]]), [["drafted", ""], ["refused", "not_allowed"]]);
  assert.equal(f.rows("SELECT valid FROM addon_events WHERE kind = 'strategy_edit'").every(row => row["valid"] === 1), true);
});

test("a newer live strategy or a draft of another person stops the edit; an earlier draft of the same person does not", async t => {
  const { f, d, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();

  await sync("officer", [editEvent(1, base)]);
  await sync("officer", [editEvent(2, base, { text: `${EDIT_TEXT}\nBUFF: Mark of the Wild` })]);
  assert.equal(drafts().length, 2);
  const made = makeBossStrategy("Kael'thas", body);

  assert.ok(made.ok);
  const other = await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: made.strategy, threadId: THREAD, draftedBy: "gm", now: NOW })));
  const posts = d.posts.length;

  await sync("officer", [editEvent(3, base)]);
  assert.equal(drafts().length, 3, "no new draft");
  assert.deepEqual(outcomes().map(row => [row["reason"], row["detail"]]).at(-1), ["newer_exists", `#${other.id}`]);
  assert.equal(d.posts.length, posts + 1, "one note in the post, no draft");
  assert.match(String(d.posts.at(-1)?.body["content"]), /was not saved as a draft/u);
  assert.equal(await run(f.d1, Effect.flatMap(StrategyStore, store => store.confirm(other.id, "gm", NOW, other.strategy))), "done");
  await sync("officer", [editEvent(4, base)]);
  assert.equal(outcomes().at(-1)?.["reason"], "newer_exists");
  assert.equal(drafts().length, 2, "the officer's two drafts are still there");
});

test("a text the bot cannot read or that is too long, a missing or other boss, or no setup is refused with the reason", async t => {
  const { f, d, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const vashj = await live("Lady Vashj", OTHER_THREAD);

  await sync("officer", [
    editEvent(1, base, { text: "## Phase\n- a\nRESIST: holy 5" }),
    editEvent(2, base, { text: `## ${"x".repeat(61)}\n- a` }),
    editEvent(3, 9999),
    editEvent(4, vashj),
    editEvent(5, base, { boss_key: "lady vashj" }),
  ]);
  await sync("officer", [editEvent(6, base, { text: `## Phase\n- ${"y".repeat(201)}` })]);
  assert.deepEqual(outcomes().map(row => [row["reason"]]), [["bad_text"], ["bad_text"], ["base_missing"], ["base_mismatch"], ["base_mismatch"], ["bad_text"]]);
  assert.match(String(outcomes()[5]?.["detail"]), /201 characters\. The most is 200\./u, "the refusal says how much to cut");
  assert.match(String(outcomes()[0]?.["detail"]), /RESIST: fire 120|school|resist/iu);
  assert.equal(drafts().length, 0);
  f.database.prepare("DELETE FROM settings WHERE key = 'boss_strategy'").run();
  await sync("officer", [editEvent(7, base)]);
  assert.equal(outcomes().at(-1)?.["reason"], "not_set_up");
  assert.equal(d.posts.length, 5, "a note for each refusal of a known strategy, and none for a missing base or a missing setup");
});

test("a refused text tells the raid lead in the post, once, and says why", async t => {
  const { f, d, env, live, editEvent, sync, outcomes } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const { device } = await sync("officer", [editEvent(1, base, { text: `## Phase\n- ${"y".repeat(201)}` })]);

  assert.deepEqual(outcomes().map(row => row["reason"]), ["bad_text"]);
  assert.equal(d.posts.length, 1);
  assert.equal(d.posts[0]?.path, `/api/v10/channels/${THREAD}/messages`);
  assert.match(String(d.posts[0]?.body["content"]), /from the game was not saved\. .*201 characters\. The most is 200\..* Nothing was changed/u);
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.equal(d.posts.length, 1, "a second sync does not post the note again");
});

test("an edit that the addon accepts is accepted by the bot, up to the same size", async t => {
  const { f, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const lines = Array.from({ length: 12 }, (_, index) => `- ${String(index).padStart(2, "0")} ${"z".repeat(88)}`);
  const text = `## Phase\n${lines.join("\n")}\nCD: Pull | Brindle | Heroism`;

  await sync("officer", [editEvent(1, base, { text })]);
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted"]);
  assert.equal(drafts().length, 1);
  const phases = Array.from({ length: 4 }, (_, index) => `## Phase ${index}\n${Array.from({ length: 5 }, () => `- ${"w".repeat(190)}`).join("\n")}`).join("\n");

  await sync("officer", [editEvent(2, base, { text: phases })]);
  assert.equal(outcomes().at(-1)?.["reason"], "bad_text");
  assert.match(String(outcomes().at(-1)?.["detail"]), /The text is \d{4} characters\. The most is 3500\. Shorten it\./u);
});

test("a Discord error leaves the event pending, and the next sync decides it once", async t => {
  const { f, d, env, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();

  d.fail.post = true;
  const { device } = await sync("officer", [editEvent(1, base)]);

  assert.equal(outcomes().length, 0, "no decision yet");
  assert.equal(drafts().length, 1, "the draft is saved, without a message");
  assert.equal(drafts()[0]?.["message_id"], null);
  const firstDraftId = drafts()[0]?.["id"];

  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 1);
  d.fail.post = false;
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.equal(outcomes().length, 0, "unconfirmed check does not decide");
  assert.equal(d.posts.length, 0, "unconfirmed check sends no second POST");
  assert.equal(drafts().length, 0, "unconfirmed draft is discarded");
  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 0, "unconfirmed attempt row is cleared");
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.equal(drafts().length, 1);
  assert.notEqual(drafts()[0]?.["id"], firstDraftId, "the next sync gets a new draft ID and marker");
  assert.equal(d.posts.length, 1);
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted"]);
  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 0);
  const second = await live("Lady Vashj", OTHER_THREAD);

  d.fail.post = true;
  d.fail.status = 403;
  await f.data.storeEvents(device, INSTALL_ONE, [editEvent(2, second, { boss_key: "lady vashj" })], UPLOAD);
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.deepEqual(outcomes().at(-1) && [outcomes().at(-1)?.["outcome"], outcomes().at(-1)?.["reason"]], ["refused", "cannot_post"]);
  assert.notEqual(outcomes().at(-1)?.["strategy_id"], null);
  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 0, "definite refusal clears the attempt row");
});

test("a lost strategy edit reply recovers past 25 later messages, and POST 429 clears the attempt row so the next sync posts once", async t => {
  const { f, d, env, live, editEvent, sync, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();

  d.fail.lostReply = true;
  d.fail.status = 500;
  const { device } = await sync("officer", [editEvent(1, base)]);

  assert.equal(outcomes().length, 0);
  assert.equal(d.posts.length, 1);
  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 1);
  const originalId = d.posts[0]?.id ?? "";

  d.posts.push({ id: "920000000000090000", path: `/api/v10/channels/${THREAD}/messages`, body: { content: d.posts[0]?.body["content"] ?? "" }, authorId: "999999999999999999" });

  for (let index = 0; index < 30; index += 1) {
    d.posts.push({ id: `92000000000009${String(index + 1).padStart(4, "0")}`, path: `/api/v10/channels/${THREAD}/messages`, body: { content: `noise ${index}` }, authorId: "999999999999999999" });
  }

  d.fail.lostReply = false;
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted"]);
  assert.equal(drafts()[0]?.["message_id"], originalId);
  assert.equal(d.posts.filter(post => post.authorId === BOT_ID).length, 1, "no second bot post");
  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 0);

  const second = await live("Lady Vashj", OTHER_THREAD);

  d.fail.post = true;
  d.fail.status = 429;
  await f.data.storeEvents(device, INSTALL_ONE, [editEvent(2, second, { boss_key: "lady vashj" })], UPLOAD);
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.equal(outcomes().length, 1);
  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 0, "429 refusal clears the attempt row");
  assert.equal(d.posts.filter(post => post.path === `/api/v10/channels/${OTHER_THREAD}/messages`).length, 0);

  d.fail.post = false;
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted", "drafted"]);
  assert.equal(d.posts.filter(post => post.path === `/api/v10/channels/${OTHER_THREAD}/messages`).length, 1, "next sync after 429 posts once");
  assert.equal(f.rows("SELECT job_key FROM post_once_attempts").length, 0);
});

test("an event is tried for 48 hours, and a missing bot token leaves it pending", async t => {
  const { f, d, env, live, editEvent, outcomes } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const device = await f.device("officer");

  await f.data.storeEvents(device, INSTALL_ONE, [editEvent(1, base)], UPLOAD);
  await run(f.d1, processStrategyEdits({ DISCORD_APPLICATION_ID: BOT_ID, DISCORD_GUILD_ID: env.DISCORD_GUILD_ID }, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.equal(outcomes().length, 0);
  assert.equal(d.posts.length, 0);
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, "2026-09-21T19:11:00.000Z"));
  assert.equal(outcomes().length, 0, "after 48 hours the event is old");
});

test("a claim stops a second sync of the same device from posting the draft twice", async t => {
  const { f, d, env, live, editEvent, outcomes } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const device = await f.device("officer");

  await f.data.storeEvents(device, INSTALL_ONE, [editEvent(1, base)], UPLOAD);
  await Promise.all([run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD)), run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD))]);
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted"]);
  assert.equal(d.posts.length, 1);
});

test("POST /api/addon/sync stores the event, makes the draft, and returns the usual reply", async t => {
  const { f, d, env, live, editEvent, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const token = await f.deviceToken("officer");

  const post = (events: unknown[]) => new Request("https://tigerteam.gg/api/addon/sync", {
    method: "POST", body: JSON.stringify({ install_id: INSTALL_ONE, events }), headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "CF-Connecting-IP": "203.0.113.7" },
  });

  const response = await runPreparedAddon(env, prepareAddonRequest(post([editEvent(1, base), { seq: 2, kind: "strategy_edit", at: RAID_START, night: "wednesday", boss_key: "kael'thas", strategy_id: base, text: "" }]), env, UPLOAD, undefined, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit())));

  assert.equal(response?.status, 200);
  assert.equal(Schema.decodeUnknownSync(looseStruct({ acked_seq: Schema.Finite }))(await response?.json()).acked_seq, 2);
  assert.equal(drafts().length, 1);
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted"]);
  assert.deepEqual(f.rows("SELECT seq, valid FROM addon_events WHERE kind = 'strategy_edit' ORDER BY seq").map(row => [row["seq"], row["valid"]]), [[1, 1], [2, 0]]);
  const standin = await f.device("standin");

  await f.data.storeEvents(standin, "install-standin-0123456", [editEvent(1, base)], UPLOAD);
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), standin, UPLOAD));
  assert.equal(outcomes().at(-1)?.["reason"], "not_allowed");
  assert.equal(drafts().length, 1);
});

test("an edit from the game keeps the IDs of a consumable whose name did not change, drops the others, and asks no one", async t => {
  const { f, d, editEvent, sync, drafts } = await fixture();

  t.after(() => f.database.close());
  const made = makeBossStrategy("Kael'thas", { ...body, pull_check: { ...body.pull_check, consumables: ["Greater Nature Protection Potion", "Flask of the Titans"] } });

  assert.ok(made.ok);
  const ids = [{ name: "Greater Nature Protection Potion", item_id: 13458, aura_spell_id: 17546 }, { name: "Flask of the Titans", item_id: 13510 }];
  const draft = await run(f.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: withConsumableIds(made.strategy, ids), threadId: THREAD, draftedBy: "gm", now: NOW })));

  assert.equal(await run(f.d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, "gm", NOW, draft.strategy))), "done");
  const base = strategyToEditText((await run(f.d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(draft.id))))?.strategy ?? assert.fail("no plan"));

  assert.doesNotMatch(base, /13458|13510/u, "the text that the game gets holds no ID");
  await sync("officer", [editEvent(1, draft.id, { text: `${base}\nBUFF: Arcane Intellect`.replace("CONSUMABLE: Flask of the Titans", "CONSUMABLE: Flask of Supreme Power") })]);
  const [saved] = drafts();
  const record = await run(f.d1, Effect.flatMap(StrategyStore, store => store.readBossStrategy(Number(saved?.["id"]))));

  assert.deepEqual(record?.strategy.pull_check.consumable_ids, [ids[0]], "the renamed consumable has no ID, and the first keeps its own");
  assert.equal(d.reads.every(read => !read.includes("wowhead")), true);
});

test("a base read that fails leaves the edit pending, and the next sync makes the draft", async t => {
  const { f, d, env, live, editEvent, outcomes, drafts } = await fixture();

  t.after(() => f.database.close());
  const base = await live();
  const device = await f.device("officer");

  await f.data.storeEvents(device, INSTALL_ONE, [editEvent(1, base)], UPLOAD);
  const busy = { prepare: (query: string) => (query.includes("FROM boss_strategies WHERE id = ?") ? rejectingDb(f.d1, new Error("D1 is busy")) : f.d1).prepare(query), batch: (statements: Parameters<NonNullable<typeof f.d1.batch>>[0]) => f.d1.batch?.(statements) ?? Promise.resolve([]) };

  await run(busy, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.deepEqual(outcomes(), [], "a failed read is not a missing base");
  assert.equal(drafts().length, 0);
  assert.deepEqual(f.rows("SELECT event_id FROM addon_strategy_edit_claims"), []);
  await run(f.d1, processStrategyEdits(env, withDiscordGlobalLimit(d.transport, createDiscordGlobalLimit()), device, UPLOAD));
  assert.deepEqual(outcomes().map(row => row["outcome"]), ["drafted"]);
  assert.equal(drafts().length, 1);
});
