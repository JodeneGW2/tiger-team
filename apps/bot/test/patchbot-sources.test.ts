import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { fetchIcyForeverNews, ICY_FOREVER_URL, parseForeverChangesNews, parseIcyForeverNews, PATCHBOT_SOURCES } from "../src/patchbot-feed.ts";
import { runPatchbot } from "../src/patchbot-jobs.ts";
import { changesEntry, changesPage, feed, feedItem, icyList, icyPost, patchbotFixture } from "./patchbot-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect } from "./run-effect.ts";

const decodeBodyRow = Schema.decodeUnknownSync(Schema.Struct({ body: Schema.String }));

const decodeEmbedUrls = Schema.decodeUnknownSync(Schema.Struct({ embeds: Schema.Array(Schema.Struct({ url: Schema.String })) }));

const decodeStateRow = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }));

const START = "2026-10-03T22:00:00.000Z";

const NEXT = "2026-10-03T22:30:00.000Z";

function postedUrls(at: ReturnType<typeof patchbotFixture>): readonly string[] {
  return at.posts().map(post => {
    const body = decodeBodyRow(post).body;

    return decodeEmbedUrls(JSON.parse(body)).embeds[0]?.url ?? "";
  });
}

function state(at: ReturnType<typeof patchbotFixture>, id: string): string | undefined {
  const row = at.database.prepare("SELECT state FROM patchbot_items WHERE id = ?").get(id);

  return row === undefined ? undefined : decodeStateRow(row).state;
}

test("a failed cancellation releases the feed reader lock and keeps the read error", async () => {
  let cancellations = 0;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.of(0xff)); },
    async cancel() {
      cancellations++;
      throw new Error("Feed cancellation failed");
    },
  });

  await assert.rejects(fetchIcyForeverNews(async () => new Response(stream)), TypeError);
  assert.equal(cancellations, 1);
  assert.equal(stream.locked, false);
});

test("Icy Veins items need the wow-forever category, and the URL comes from the slug", () => {
  const items = parseIcyForeverNews(icyList(
    icyPost(10, [2910], "2026-10-03T22:10:00", "real-news"),
    icyPost(11, [7], "2026-10-03T22:10:00", "other-wow-news"),
    icyPost(12, [7, 1676, 2910], "2026-10-03T22:11:00", "multi-category"),
    icyPost(10, [2910], "2026-10-03T22:10:00", "real-news"),
  ));

  assert.deepEqual(items.map(item => item.id), ["icy-10", "icy-12"]);
  assert.equal(items[0]?.url, "https://www.icy-veins.com/wow-forever/news/real-news/");
  assert.equal(items[0]?.title, "Forever – news & more");
  assert.equal(items[0]?.summary, "Icy & summary.");
  assert.equal(items[0]?.published_at, "2026-10-03T22:10:00.000Z");
  assert.ok(new URL(ICY_FOREVER_URL).searchParams.get("categories") === "2910");
});

test("Icy Veins data with a bad slug, date or JSON fails and a title alone admits nothing", () => {
  for (const json of [
    "<html>blocked</html>",
    '{"code":"rest_no_route"}',
    icyList(icyPost(1, [2910], "2026-10-03T22:10:00", "../escape")),
    icyList(icyPost(1, [2910], "2026-10-03T22:10:00", "Upper Case")),
    icyList(icyPost(1, [2910], "03 Oct 2026")),
    JSON.stringify([{ ...icyPost(1), id: "one" }]),
  ]) assert.throws(() => parseIcyForeverNews(json));

  assert.deepEqual(parseIcyForeverNews(icyList({ ...icyPost(1, [7]), title: { rendered: "WoW Forever launch" } })), []);
  assert.deepEqual(parseIcyForeverNews("[]"), []);
});

test("ForeverChanges reads builds and hotfixes after the list marker and ignores the forum posts above it", () => {
  const items = parseForeverChangesNews(changesPage(
    changesEntry("1.60.1.70685", "2026-10-28", "Build 1.60.1.70685", "None of this is confirmed."),
    changesEntry("hotfix-2026-10-28", "2026-10-28", "Hotfix"),
    changesEntry("announced-2026-10-26", "2026-10-26", "Announced for launch"),
    changesEntry("preview-2026-10-25", "2026-10-25", "Preview"),
    changesEntry("hotfix-2026-10-28", "2026-10-28", "Hotfix"),
  ));

  assert.deepEqual(items.map(item => item.id), ["fc-1.60.1.70685", "fc-hotfix-2026-10-28", "fc-announced-2026-10-26"]);
  assert.equal(items[0]?.title, "ForeverChanges: Build 1.60.1.70685, October 3, 2026");
  assert.equal(items[0]?.summary, "None of this is confirmed. talents");
  assert.equal(items[0]?.url, "https://foreverchanges.pro/patch-notes#1.60.1.70685");
  assert.equal(items[0]?.published_at, "2026-10-28T00:00:00.000Z");
  assert.deepEqual(parseForeverChangesNews(changesPage()), []);
});

test("ForeverChanges fails on a layout change and reads only a list without items as empty", () => {
  assert.throws(() => parseForeverChangesNews("<html>Loading the page…</html>"), /invalid data/u);
  assert.throws(() => parseForeverChangesNews(changesPage('<li id="1.60.1.70685"><span>New markup</span></li>')), /invalid data/u);
  assert.throws(() => parseForeverChangesNews(changesPage(changesEntry("preview-2026-10-25", "2026-10-25"))), /invalid data/u);
  assert.deepEqual(parseForeverChangesNews(changesPage()), []);
});

test("ForeverChanges ignores entries outside the builds list and reads nested lists in it", () => {
  const hotfix = changesEntry("hotfix-2026-10-28", "2026-10-28");

  assert.deepEqual(parseForeverChangesNews(`<ol class="bt-builds pn-builds"></ol>${hotfix}`), []);
  assert.deepEqual(parseForeverChangesNews(`${changesPage()}<ol>${hotfix}</ol>${hotfix}`), []);

  const nested = changesEntry("1.60.1.70685", "2026-10-28").replace("<ul>", "<ol><li>Step</li></ol><ul>");
  const items = parseForeverChangesNews(changesPage(nested, hotfix) + hotfix.replace("hotfix-2026-10-28", "hotfix-2026-10-29"));

  assert.deepEqual(items.map(item => item.id), ["fc-1.60.1.70685", "fc-hotfix-2026-10-28"]);
});

function movedIdEntries(): readonly string[] {
  const entry = changesEntry("hotfix-2026-10-27", "2026-10-27");

  return [
    entry.replace('<li id="hotfix-2026-10-27">', '<li class="entry" id="hotfix-2026-10-27">'),
    entry.replace('<li id="hotfix-2026-10-27">', "<li\n  class='entry'\n  id = 'hotfix-2026-10-27' >"),
    entry.replace('<li id="hotfix-2026-10-27">', '<li id="hotfix-2026-10-27" class="entry"  >').replace('<h2>', "<h2 >"),
    entry.replace('<li id="hotfix-2026-10-27">', "<li id='hotfix-2026-10-27'>"),
  ];
}

test("ForeverChanges fails on a known entry whose list item has other attributes, spacing or quotes", () => {
  const good = changesEntry("1.60.1.70685", "2026-10-28");

  for (const moved of movedIdEntries()) {
    assert.throws(() => parseForeverChangesNews(changesPage(good, moved)), /invalid data/u);
    assert.throws(() => parseForeverChangesNews(changesPage(moved, good)), /invalid data/u);
  }

  const other = changesEntry("hotfix-2026-10-27", "2026-10-27").replace('<li id="hotfix-2026-10-27">', '<li class="entry" data-id="hotfix-2026-10-27">');

  assert.deepEqual(parseForeverChangesNews(changesPage(good, other)).map(item => item.id), ["fc-1.60.1.70685"]);

  const unknown = changesEntry("preview-2026-10-27", "2026-10-27").replace('<li id="preview-2026-10-27">', "<li class='entry' id='preview-2026-10-27'>");

  assert.deepEqual(parseForeverChangesNews(changesPage(good, unknown)).map(item => item.id), ["fc-1.60.1.70685"]);
});

test("ForeverChanges fails on a cut page or a known entry that it cannot read, but not on an unknown kind", () => {
  const good = changesEntry("1.60.1.70685", "2026-10-28");
  const changed = changesEntry("hotfix-2026-10-28", "2026-10-28").replace('<span class="pn-version">', '<span class="pn-label">');

  assert.throws(() => parseForeverChangesNews(changesPage(good, changed)), /invalid data/u);
  assert.throws(() => parseForeverChangesNews(changesPage(changed, good)), /invalid data/u);
  assert.throws(() => parseForeverChangesNews(changesPage(good).replace("</ol></html>", "")), /invalid data/u);
  assert.throws(() => parseForeverChangesNews(changesPage(good, good.slice(0, 120)).replace("</ol></html>", "")), /invalid data/u);
  assert.throws(() => parseForeverChangesNews(changesPage(good.replace("<ul>", "<ol><ul>"))), /invalid data/u);
  assert.deepEqual(parseForeverChangesNews(changesPage(good, changesEntry("preview-2026-10-25", "2026-10-25"))).map(item => item.id), ["fc-1.60.1.70685"]);
});

test("dates that do not exist in the calendar are refused", () => {
  assert.throws(() => parseForeverChangesNews(changesPage(changesEntry("hotfix-2026-02-30", "2026-02-30"))), /invalid Forever item/u);
  assert.throws(() => parseIcyForeverNews(icyList(icyPost(1, [2910], "2026-02-30T10:00:00"))), /invalid Forever item/u);
  assert.throws(() => parseIcyForeverNews(icyList(icyPost(1, [2910], "2026-10-03T25:00:00"))), /invalid Forever item/u);
});

test("added sources never collide with numeric Wowhead IDs", () => {
  const ids = [...parseIcyForeverNews(icyList(icyPost(1))), ...parseForeverChangesNews(changesPage(changesEntry("1.60.1.70685")))].map(item => item.id);

  assert.deepEqual(ids, ["icy-1", "fc-1.60.1.70685"]);
});

test("the first good poll of an added source skips its current items; later items post once", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  at.database.prepare("UPDATE patchbot_state SET initialized_at = '2026-09-01T00:00:00.000Z', backfilled_at = '2026-09-01T00:00:00.000Z'").run();
  await at.setFeed(icyList(icyPost(1, [2910], "2026-09-20T10:00:00"), icyPost(2, [2910], "2026-10-02T10:00:00")), 200, "icy-veins");
  await at.setFeed(changesPage(changesEntry("1.60.1.70685", "2026-10-02"), changesEntry("hotfix-2026-10-03", "2026-10-03")), 200, "foreverchanges");
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 0);
  assert.equal(state(at, "icy-2"), "skipped");
  assert.equal(state(at, "fc-hotfix-2026-10-03"), "skipped");

  await at.setFeed(icyList(icyPost(3, [2910], "2026-10-03T22:20:00"), icyPost(1, [2910], "2026-09-20T10:00:00"), icyPost(4, [7], "2026-10-03T22:21:00")), 200, "icy-veins");
  await at.setFeed(changesPage(changesEntry("hotfix-2026-10-03", "2026-10-03"), changesEntry("hotfix-2026-10-04", "2026-10-04")), 200, "foreverchanges");
  await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.deepEqual(postedUrls(at), ["https://www.icy-veins.com/wow-forever/news/forever-news-3/", "https://foreverchanges.pro/patch-notes#hotfix-2026-10-04"]);
  assert.equal(state(at, "icy-4"), undefined);
  assert.equal(at.feedCalls("icy-veins"), 2);
});

test("a new source on an old install does not post history that is newer than the Wowhead baseline", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  at.database.prepare("UPDATE patchbot_state SET initialized_at = '2026-09-01T00:00:00.000Z', backfilled_at = '2026-09-01T00:00:00.000Z'").run();
  const posts = Array.from({ length: 20 }, (_, index) => icyPost(index + 1, [2910], `2026-09-${String(index + 2).padStart(2, "0")}T10:00:00`));
  await at.setFeed(icyList(...posts), 200, "icy-veins");
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 0);
  assert.equal(at.database.prepare("SELECT COUNT(*) AS count FROM patchbot_items WHERE state = 'skipped'").get()?.["count"], 20);
});

test("Wowhead backfill takes only numeric Wowhead items, not added sources", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z"), feedItem(2, "Forever", "2026-10-03T21:01:00Z")));
  await at.setFeed(icyList(icyPost(9, [2910], "2026-10-03T21:30:00")), 200, "icy-veins");
  await at.setFeed(changesPage(changesEntry("hotfix-2026-10-03", "2026-10-03")), 200, "foreverchanges");
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.deepEqual(postedUrls(at), ["https://www.wowhead.com/news=1/news", "https://www.wowhead.com/news=2/news"]);
  assert.equal(state(at, "icy-9"), "skipped");
  assert.equal(state(at, "fc-hotfix-2026-10-03"), "skipped");
});

test("an outage of one added source does not stop the others or change its own baseline", async t => {
  t.mock.method(console, "warn", () => {});
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));
  await at.setFeed("Unavailable", 503, "icy-veins");
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await at.setFeed(feed(feedItem(1), feedItem(2, "Forever", "2026-10-03T22:10:00Z")));
  await at.setFeed(changesPage(changesEntry("hotfix-2026-10-03", "2026-10-03")), 200, "foreverchanges");
  await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 3);
  assert.equal(at.database.prepare("SELECT initialized_at FROM patchbot_sources WHERE source = 'icy-veins'").get()?.["initialized_at"], null);
  assert.equal(at.database.prepare("SELECT initialized_at FROM patchbot_sources WHERE source = 'foreverchanges'").get()?.["initialized_at"], START);

  await at.setFeed(icyList(icyPost(5, [2910], "2026-10-03T22:40:00")), 200, "icy-veins");
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T23:00:00.000Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(state(at, "icy-5"), "skipped");
  assert.equal(at.posts().length, 3);
});

test("a bad Icy Veins or ForeverChanges body saves nothing and leaves Wowhead delivery working", async t => {
  t.mock.method(console, "warn", () => {});
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));
  await at.setFeed("<html>blocked</html>", 200, "icy-veins");
  await at.setFeed("<html>new layout</html>", 200, "foreverchanges");
  const seeded = at.database.prepare("SELECT source, last_success_at FROM patchbot_sources ORDER BY source").all();

  await assert.rejects(runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), /feed_invalid_data/u);
  assert.equal(at.posts().length, 1);
  assert.equal(at.database.prepare("SELECT COUNT(*) AS count FROM patchbot_items WHERE id NOT GLOB '[0-9]*'").get()?.["count"], 0);
  assert.equal(at.database.prepare("SELECT COUNT(*) AS count FROM patchbot_sources WHERE initialized_at IS NOT NULL").get()?.["count"], 0);
  assert.deepEqual(at.database.prepare("SELECT source, last_success_at FROM patchbot_sources ORDER BY source").all(), seeded);
});

test("a partial or cut ForeverChanges page sets no baseline, and the repaired page then posts no history", async t => {
  t.mock.method(console, "warn", () => {});
  const good = changesEntry("1.60.1.70685", "2026-10-28");
  const older = changesEntry("hotfix-2026-10-27", "2026-10-27");
  const broken = older.replace('<span class="pn-version">', '<span class="pn-label">');
  const moved = movedIdEntries();

  for (const [name, page] of [
    ["changed markup", changesPage(good, broken)],
    ["cut page", changesPage(good, older).replace("</ol></html>", "")],
    ["moved ID attribute", changesPage(good, moved[0] ?? "")],
    ["spaced single quoted ID", changesPage(good, moved[1] ?? "")],
  ] as const) {
    const at = patchbotFixture();
    t.after(() => at.close());
    const seeded = at.database.prepare("SELECT source, initialized_at, last_success_at FROM patchbot_sources ORDER BY source").all();
    await at.setFeed(page, 200, "foreverchanges");
    await assert.rejects(runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), /feed_invalid_data/u, name);
    assert.deepEqual(at.database.prepare("SELECT source, initialized_at, last_success_at FROM patchbot_sources ORDER BY source").all().filter(row => row["source"] === "foreverchanges"),
      seeded.filter(row => row["source"] === "foreverchanges"), name);
    assert.equal(at.database.prepare("SELECT COUNT(*) AS count FROM patchbot_items").get()?.["count"], 0, name);

    await at.setFeed(changesPage(good, older), 200, "foreverchanges");
    await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
    assert.equal(at.posts().length, 0, name);
    assert.equal(state(at, "fc-hotfix-2026-10-27"), "skipped", name);
    assert.equal(at.database.prepare("SELECT initialized_at FROM patchbot_sources WHERE source = 'foreverchanges'").get()?.["initialized_at"], NEXT, name);
  }
});

test("a retry in the same slot does not read a source again that already read its feed", async t => {
  t.mock.method(console, "warn", () => {});
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed("Unavailable", 503);
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T22:10:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T22:15:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.feedCalls("wowhead"), 2);
  assert.equal(at.feedCalls("icy-veins"), 1);
  assert.equal(at.feedCalls("foreverchanges"), 1);
});

test("an added source outage of a day or more fails the job with its own code while Wowhead still posts", async t => {
  t.mock.method(console, "warn", () => {});
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await at.setFeed("Forbidden", 403, "foreverchanges");
  await at.setFeed(feed(feedItem(1), feedItem(2, "Forever", "2026-10-04T21:30:00Z")));
  at.database.prepare("UPDATE patchbot_sources SET last_success_at = ? WHERE source = 'foreverchanges'").run(START);
  await runEffect(at.env, runPatchbot(at.env, "2026-10-04T21:00:00.000Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 2);
  await at.setFeed(feed(feedItem(1), feedItem(2, "Forever", "2026-10-04T21:30:00Z"), feedItem(3, "Forever", "2026-10-04T22:10:00Z")));
  await assert.rejects(runEffect(at.env, runPatchbot(at.env, "2026-10-04T22:30:00.000Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), /patchbot_fetch: feed_http_403/u);
  assert.equal(at.posts().length, 3);
});

test("the stage routes every source URL to its fake and never to the network", async () => {
  const { routeDiscordToFake } = await import("../src/e2e-stage.ts");
  const realFetch = globalThis.fetch;
  const seen: string[] = [];

  const fake = {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      seen.push(String(input));

      return new Response("{}");
    },
  };

  try {
    globalThis.fetch = async input => { throw new Error(`Real network use: ${String(input)}`); };

    routeDiscordToFake({ PUBLIC_SITE_ORIGIN: "https://stage.test", DISCORD_FAKE: fake });

    for (const { url } of PATCHBOT_SOURCES) await fetch(url);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.deepEqual(seen, [
    "https://fake.test/__patchbot-feed",
    "https://fake.test/__patchbot-feed/icy-veins",
    "https://fake.test/__patchbot-feed/foreverchanges",
  ]);
});

test("the captured live Icy Veins and ForeverChanges data parse to the expected items", () => {
  const icy = parseIcyForeverNews(readFileSync(new URL("./fixtures/icy-forever-posts.json", import.meta.url), "utf8"));

  assert.equal(icy.length, 3);
  assert.ok(icy.every(item => /^icy-\d+$/u.test(item.id) && item.url.startsWith("https://www.icy-veins.com/wow-forever/news/") && item.url.endsWith("/")));
  assert.equal(icy[0]?.id, "icy-162686");

  const changes = parseForeverChangesNews(readFileSync(new URL("./fixtures/foreverchanges-patch-notes.html", import.meta.url), "utf8"));

  assert.deepEqual(changes.map(item => item.id), ["fc-1.60.1.70685", "fc-hotfix-2026-10-28", "fc-1.60.1.70658"]);
  assert.ok(changes.every(item => item.url.startsWith("https://foreverchanges.pro/patch-notes#") && item.published_at === "2026-10-28T00:00:00.000Z"));
  assert.ok(changes.every(item => item.summary.length > 0 && !item.summary.includes("<")));
});
