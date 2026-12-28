import { migrate, migrateBefore } from "./core/migrations.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, DISCORD_POST_MARKER_PREFIX, withHiddenMarker, type DiscordMessage } from "@tiger/core/discord";
import { SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { fetchPatchbotFeed, parsePatchbotFeed, PATCHBOT_FEED_URL } from "../src/patchbot-feed.ts";
import { runPatchbot } from "../src/patchbot-jobs.ts";
import { feed, feedItem, PATCHBOT_CHANNEL, patchbotFixture } from "./patchbot-fixture.ts";
import { run as runEffect } from "./run-effect.ts";

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeBodyRow = Schema.decodeUnknownSync(Schema.Struct({ body: Schema.String }));

const decodeEmbedUrls = Schema.decodeUnknownSync(Schema.Struct({ embeds: Schema.Array(Schema.Struct({ url: Schema.String })) }));

const decodeEmbedPayload = Schema.decodeUnknownSync(Schema.Struct({ embeds: Schema.Array(Schema.Struct({ title: Schema.String, description: Schema.String, timestamp: Schema.String })), allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) }));

const decodePostBody = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String), embeds: Schema.optional(Schema.Array(Schema.Struct({ title: Schema.String }))) }));

const START = "2026-10-03T21:40:00.000Z";

const NEXT = "2026-10-03T22:10:00.000Z";

test("fresh and initialized installs send only the newest five skipped items, oldest first, once", async t => {
  for (const initialized of [false, true]) {
    const at = patchbotFixture();
    t.after(() => at.close());
    const items = Array.from({ length: 8 }, (_, index) => feedItem(index + 1, "Forever", `2026-10-03T21:0${index}:00Z`));

    if (initialized) {
      at.database.prepare("UPDATE patchbot_state SET initialized_at = ?").run(START);

      for (const item of parsePatchbotFeed(feed(...items))) {
        at.database.prepare(`
          INSERT INTO patchbot_items (id, title, summary, url, published_at, state, created_at)
          VALUES (?, ?, ?, ?, ?, 'skipped', ?)
        `).run(item.id, item.title, item.summary, item.url, item.published_at, START);
      }

      at.database.prepare("UPDATE patchbot_items SET state = 'posted', result_ref = 'existing' WHERE id = '8'").run();
      at.database.prepare("UPDATE patchbot_items SET state = 'pending' WHERE id = '1'").run();
    }

    await at.setFeed(initialized ? feed() : feed(...items.toReversed()));
    await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));

    const urls = at.posts().map(post => {
      const body = decodeBodyRow(post).body;

      return decodeEmbedUrls(JSON.parse(body)).embeds[0]?.url;
    });

    assert.deepEqual(urls, (initialized ? [1, 3, 4, 5, 6, 7] : [4, 5, 6, 7, 8])
      .map(id => `https://www.wowhead.com/news=${id}/news`));
    assert.equal(at.database.prepare("SELECT backfilled_at FROM patchbot_state").get()?.["backfilled_at"], START);
    assert.equal(at.database.prepare("SELECT state FROM patchbot_items WHERE id = '2'").get()?.["state"], "skipped");

    await at.setFeed(feed(...items, feedItem(9, "Forever", "2026-10-03T21:09:00Z")));
    await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
    assert.equal(at.posts().length, urls.length);
    assert.equal(at.database.prepare("SELECT state FROM patchbot_items WHERE id = '9'").get()?.["state"], "skipped");
    assert.equal(at.database.prepare("SELECT backfilled_at FROM patchbot_state").get()?.["backfilled_at"], START);
  }
});

test("Forever category admits news without a title rule and excludes mixed WoW items", () => {
  const items = parsePatchbotFeed(feed(
    feedItem(1, "Forever", START, "Skyborne &amp; camps"),
    feedItem(2, "WoW", START, "Forever and Midnight patch notes"),
    feedItem(3, "Forever", START, "Hotfixes"),
    feedItem(1, "Forever", START, "Skyborne &amp; camps"),
  ));

  assert.deepEqual(items.map(item => item.id), ["1", "3"]);
  assert.equal(items[0]?.title, "Skyborne & camps");
  assert.equal(items[0]?.summary, "News & updates.");
});

test("feed accepts multiple category tags, absent summaries and empty feeds", () => {
  const xml = feed(feedItem(1).replace("<category>Forever</category>", "<category>WoW</category><category>Forever</category>")
    .replace(/<description>[\s\S]*?<\/description>/u, ""));

  assert.equal(parsePatchbotFeed(xml)[0]?.summary, "");
  assert.deepEqual(parsePatchbotFeed(feed()), []);
});

test("feed refuses malformed XML, unsafe URLs, invalid dates and entity declarations", () => {
  for (const xml of [
    "<rss><channel>",
    "<html>Unavailable</html>",
    '<!DOCTYPE rss [<!ENTITY x "bad">]>' + feed(),
    feed(feedItem(1).replace("https://www.wowhead.com/news=1/news", "https://other.test/news=1/news")),
    feed(feedItem(1, "Forever", "no date")),
  ]) assert.throws(() => parsePatchbotFeed(xml));
});

test("body limits refuse an oversized streamed feed and a redirect", async () => {
  let cancelled = false;

  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(1_000_001)); },
    cancel() { cancelled = true; },
  });

  await assert.rejects(fetchPatchbotFeed(async () => new Response(body)), /size limit/u);
  assert.equal(cancelled, true);
  await assert.rejects(fetchPatchbotFeed(async () => new Response(null, { status: 302 })), /request failed/u);
});

test("first successful poll records the baseline; repeat ticks and concurrent calls fetch once", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));
  await Promise.all([runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())))]);
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T22:00:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.feedCalls(), 1);
  assert.equal(at.posts().length, 1);
  assert.equal(at.database.prepare("SELECT state FROM patchbot_items WHERE id = '1'").get()?.["state"], "posted");

  await at.setFeed(feed(feedItem(1), feedItem(2), feedItem(3, "WoW"), feedItem(4, "Forever", "2026-10-03T21:35:00Z")));
  await Promise.all([runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())))]);
  await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T22:30:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.feedCalls(), 2);
  assert.equal(at.posts().length, 2);
  assert.equal(at.database.prepare("SELECT state FROM patchbot_items WHERE id = '4'").get()?.["state"], "skipped");

  const body = decodeBodyRow(at.posts()[1]).body;
  const payload = decodeEmbedPayload(JSON.parse(body));

  assert.equal(payload.embeds[0]?.title, "New Forever news");
  assert.equal(payload.embeds[0]?.description, "News & updates.\nhttps://www.wowhead.com/news=2/news");
  assert.equal(payload.embeds[0]?.timestamp, "2026-10-03T22:10:00.000Z");
  assert.deepEqual(payload.allowed_mentions.parse, []);
});

test("an initial source outage does not initialize; recovery sends the initial items", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  t.mock.method(console, "warn", () => {});
  await at.setFeed("Unavailable", 503);
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.database.prepare("SELECT initialized_at FROM patchbot_state").get()?.["initialized_at"], null);
  assert.equal(at.database.prepare("SELECT backfilled_at FROM patchbot_state").get()?.["backfilled_at"], null);
  await at.setFeed(feed(feedItem(1)));
  await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 1);
});

test("a refused Discord post stays pending and can be sent during a feed outage", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed());
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await at.setFeed(feed(feedItem(1)));

  const refused: typeof fetch = (input, init) => init?.method === "POST"
    ? Promise.resolve(Response.json({ code: 50013 }, { status: 403 })) : at.transport(input, init);

  await assert.rejects(runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(refused, createDiscordGlobalLimit()))), /403/u);
  assert.equal(at.database.prepare("SELECT state FROM patchbot_items").get()?.["state"], "pending");
  t.mock.method(console, "warn", () => {});
  await at.setFeed("Unavailable", 503);
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T22:40:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 1);
  assert.equal(at.database.prepare("SELECT state FROM patchbot_items").get()?.["state"], "posted");
});

test("accepted posts with a lost reply or lost D1 result are recovered without duplicates", async t => {
  for (const fault of ["reply", "database"]) {
    const at = patchbotFixture();
    t.after(() => at.close());
    await at.setFeed(feed());
    await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
    await at.setFeed(feed(feedItem(1)));

    if (fault === "database") at.database.exec(`CREATE TRIGGER fail_result BEFORE UPDATE OF result_ref ON patchbot_items BEGIN SELECT RAISE(ABORT, 'lost result'); END`);

    const failing: typeof fetch = async (input, init) => {
      const response = await at.transport(input, init);

      if (fault === "reply" && init?.method === "POST") throw new Error("lost reply");

      return response;
    };

    await assert.rejects(runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(failing, createDiscordGlobalLimit()))), /lost/u);

    if (fault === "database") at.database.exec("DROP TRIGGER fail_result");
    await at.setFeed(feed());
    await runEffect(at.env, runPatchbot(at.env, "2026-10-03T22:40:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
    assert.equal(at.posts().length, 1, fault);
    assert.equal(at.database.prepare("SELECT state FROM patchbot_items").get()?.["state"], "posted");
  }
});

test("a bad feed leaves the baseline unchanged; disabled configuration makes no calls", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed("<html>error</html>");
  await assert.rejects(runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))));
  assert.equal(at.database.prepare("SELECT initialized_at FROM patchbot_state").get()?.["initialized_at"], null);
  await runEffect(at.env, runPatchbot({ ...at.env, DISCORD_PATCHBOT_CHANNEL_ID: "" }, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.feedCalls(), 1);
});

test("an expired poll lease allows the next slot to recover durable items", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  at.database.prepare("UPDATE patchbot_state SET lease_token = 'stale', lease_until = ?, initialized_at = ?")
    .run(Date.now() - 1, START);
  await at.setFeed(feed(feedItem(1)));
  await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 1);
});

test("a failed poll retries in the same half-hour and does not duplicate saved delivery", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  const warnings = t.mock.method(console, "warn", () => {});
  await at.setFeed("Private upstream payload", 503);
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(call => call.arguments)), /Private upstream payload/u);
  await at.setFeed(feed(feedItem(1)));
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T21:45:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T21:50:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.feedCalls(), 2);
  assert.equal(at.posts().length, 1);
  assert.equal(at.database.prepare("SELECT lease_until FROM patchbot_state").get()?.lease_until, 0);
});

test("feed save failures have a separate safe code and can retry without losing the baseline", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(feedItem(1)));
  at.database.exec("CREATE TRIGGER fail_feed BEFORE INSERT ON patchbot_items BEGIN SELECT RAISE(ABORT, 'Private storage payload'); END");
  await assert.rejects(runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /patchbot_save/u);
    assert.doesNotMatch(error.message, /Private storage payload/u);

    return true;
  });
  assert.equal(at.database.prepare("SELECT initialized_at FROM patchbot_state").get()?.initialized_at, null);
  at.database.exec("DROP TRIGGER fail_feed");
  await runEffect(at.env, runPatchbot(at.env, "2026-10-03T21:45:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  assert.equal(at.posts().length, 1);
});

test("feed requests identify the RSS client without cookies or browser headers", async () => {
  let calls = 0;

  const items = await fetchPatchbotFeed(async (input, init) => {
    calls++;
    assert.equal(String(input), "https://www.wowhead.com/news/rss/forever");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("User-Agent"), "TigerTeamRSS/1.0 (+https://tigerteam.gg)");
    assert.equal(headers.has("Cookie"), false);
    assert.equal(headers.has("Authorization"), false);
    assert.equal(init?.redirect, "manual");

    return new Response(feed(feedItem(1)));
  });

  assert.equal(calls, 1);
  assert.equal(items.length, 1);
});

test("a feed block, rate limit, server error, timeout or lost connection only warns for less than a day", async t => {
  const warnings = t.mock.method(console, "warn", () => {});

  const refused = async (at: ReturnType<typeof patchbotFixture>, status: number): Promise<typeof fetch> => {
    await at.setFeed("Refused", status);

    return at.transport;
  };

  const broken = (at: ReturnType<typeof patchbotFixture>, error: Error): typeof fetch => (input, init) =>
    String(input) === PATCHBOT_FEED_URL ? Promise.reject(error) : at.transport(input, init);

  const faults: ReadonlyArray<readonly [string, (at: ReturnType<typeof patchbotFixture>) => Promise<typeof fetch>]> = [
    ["403", at => refused(at, 403)],
    ["429", at => refused(at, 429)],
    ["500", at => refused(at, 500)],
    ["504", at => refused(at, 504)],
    ["timeout", async at => broken(at, new DOMException("Private URL", "TimeoutError"))],
    ["network", async at => broken(at, new TypeError("Network connection lost."))],
  ];

  for (const [name, setup] of faults) {
    const at = patchbotFixture();
    t.after(() => at.close());
    await at.setFeed(feed(feedItem(1)));
    await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
    const transport = await setup(at);
    warnings.mock.resetCalls();
    await runEffect(at.env, runPatchbot(at.env, "2026-10-04T21:39:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    const logged = warnings.mock.calls.map(call => String(call.arguments[0]));
    assert.ok(logged.some(line => line.includes('"event":"patchbot_poll"') && line.includes('"outcome":"failed"')), name);
    assert.doesNotMatch(logged.join("\n"), /Private URL/u, name);
    assert.equal(at.database.prepare("SELECT last_success_at FROM patchbot_state").get()?.["last_success_at"], START, name);
  }
});

test("a feed outage of a day or more fails the job with the feed code", async t => {
  t.mock.method(console, "warn", () => {});
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(feedItem(1)));
  await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await at.setFeed("Forbidden", 403);
  await runEffect(at.env, runPatchbot(at.env, "2026-10-04T21:39:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
  await assert.rejects(runEffect(at.env, runPatchbot(at.env, "2026-10-04T21:40:00Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), /patchbot_fetch: feed_http_403/u);
  assert.equal(at.database.prepare("SELECT lease_until FROM patchbot_state").get()?.["lease_until"], 0);
});

test("other feed faults still fail the job at once", async t => {
  t.mock.method(console, "warn", () => {});

  for (const [status, body, pattern] of [[404, "Gone", /feed_http_404/u], [200, "<rss><channel>", /feed_invalid_xml/u]] as const) {
    const at = patchbotFixture();
    t.after(() => at.close());
    await at.setFeed(feed(feedItem(1)));
    await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
    await at.setFeed(body, status);
    await assert.rejects(runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit()))), pattern);
  }
});

test("each Discord call of a run renews the delivery lease first, and a lost lease stops the run", async t => {
  for (const lost of [false, true]) {
    const at = patchbotFixture();
    t.after(() => at.close());
    t.mock.method(console, "warn", () => {});
    await at.setFeed(feed());
    await runEffect(at.env, runPatchbot(at.env, START, withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));
    await at.setFeed(feed(feedItem(1)));
    const calls: string[] = [];

    const leased: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname === "discord.com") {
        const renewed = Number(at.database.prepare("SELECT lease_until FROM patchbot_state").get()?.["lease_until"]) > 0;
        calls.push(`${init?.method} ${url.pathname.replace(/\d{17,20}/gu, "<id>")}${url.search} ${new Headers(init?.headers).get("authorization")} ${new Headers(init?.headers).get("content-type")} renewed=${renewed}`);
        at.database.prepare(lost ? "UPDATE patchbot_state SET lease_token = 'other-run'" : "UPDATE patchbot_state SET lease_until = 0").run();
      }

      return at.transport(input, init);
    };

    if (lost) {
      await assert.rejects(runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(leased, createDiscordGlobalLimit()))), { message: "Patchbot lost its delivery lease" });
    } else {
      await runEffect(at.env, runPatchbot(at.env, NEXT, withDiscordGlobalLimit(leased, createDiscordGlobalLimit())));
    }

    assert.deepEqual(calls, [
      "GET /api/v10/channels/<id>/messages?limit=25 Bot local-test-token null renewed=true",
      ...lost ? [] : ["POST /api/v10/channels/<id>/messages Bot local-test-token application/json renewed=true"],
    ], String(lost));
  }
});

function openDatabaseUpgradedThrough169(seedBefore169: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");

  const remaining = migrateBefore(database, "169_post_once_attempts.sql");
  seedBefore169(database);
  migrate(database, remaining);

  return { database, d1: new SqliteD1(database) };
}

function insertPendingItem(database: DatabaseSync, id: string, publishedAt: string, title = `News ${id}`): void {
  database.prepare(`
    INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, result_ref, created_at)
    VALUES (?, ?, 'Summary.', '', ?, ?, 'pending', NULL, ?)
  `).run(id, title, `https://www.wowhead.com/news=${id}/news`, publishedAt, publishedAt);
}

test("unmatched pre-169 legacy pending items stay pending for review and never block later fresh items beyond the batch", async t => {
  const at = patchbotFixture();
  const dayThread = "300000000000000099";
  const botId = at.env.DISCORD_APPLICATION_ID;

  const { database, d1 } = openDatabaseUpgradedThrough169(db => {
    db.prepare("UPDATE patchbot_state SET initialized_at = ?, backfilled_at = ?, last_success_at = ? WHERE id = 1").run(START, START, START);
    db.prepare("INSERT INTO forever_news_days (day, thread_id, thread_name, created_at) VALUES ('2026-10-03', ?, 'Forever news · Sat Oct 3', ?)").run(dayThread, START);

    for (let index = 1; index <= 25; index++) {
      const padded = String(index).padStart(2, "0");
      insertPendingItem(db, `legacy-${padded}`, `2026-10-03T18:${padded}:00.000Z`, `Legacy ${padded}`);
    }

    insertPendingItem(db, "legacy-26", "2026-10-03T18:26:00.000Z", "Legacy 26");
    insertPendingItem(db, "legacy-urgent", "2026-10-03T18:00:00.000Z", "Servers down for emergency maintenance");
  });

  t.after(() => {
    database.close();
    at.close();
  });

  const legacyCount = database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key LIKE 'patchbot:%' AND origin = 'legacy'").get()?.["n"];
  assert.equal(legacyCount, 27, "migration 169 marks all 27 pre-upgrade pending items as legacy");

  insertPendingItem(database, "fresh-1", "2026-10-03T19:01:00.000Z", "Fresh 1");
  insertPendingItem(database, "fresh-2", "2026-10-03T19:02:00.000Z", "Fresh 2");

  const recoveredMarker = withHiddenMarker({ content: "" }, `${DISCORD_POST_MARKER_PREFIX}patchbot:legacy-26`);

  const history = new Map<string, DiscordMessage[]>([
    [dayThread, [{ id: "700000000000000026", channel_id: dayThread, author: { id: botId }, content: recoveredMarker.content }]],
    [PATCHBOT_CHANNEL, []],
  ]);

  const postedTitles: string[] = [];
  let nextId = 700_000_000_000_000_100n;

  await at.setFeed(feed());
  const warnings = t.mock.method(console, "warn", () => {});

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const match = /^\/api\/v10\/channels\/(\d+)\/messages$/u.exec(url.pathname);

    if (url.hostname === "discord.com" && match !== null) {
      const channelId = match[1] ?? "";
      const list = history.get(channelId) ?? [];

      if (method === "GET") {
        const after = url.searchParams.get("after");
        const limit = Number(url.searchParams.get("limit") ?? "25");

        const page = after === null
          ? [...list].reverse().slice(0, limit)
          : list.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse();

        return Response.json(page);
      }

      if (method === "POST") {
        const body = decodePostBody(JSON.parse(decodeString(init?.body)));
        const title = body.embeds?.[0]?.title ?? "";
        postedTitles.push(title);
        const id = String(++nextId);
        list.push({ id, channel_id: channelId, author: { id: botId }, content: body.content });
        history.set(channelId, list);

        return Response.json({ id, channel_id: channelId, author: { id: botId } });
      }
    }

    return at.transport(input, init);
  };

  const env = { ...at.env, DB: d1 };

  await runEffect(env, runPatchbot(env, NEXT, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.deepEqual(postedTitles, ["Fresh 1", "Fresh 2"], "fresh items beyond 27 older legacy items post on the first poll");
  assert.equal(database.prepare("SELECT state FROM patchbot_items WHERE id = 'fresh-1'").get()?.["state"], "posted");
  assert.equal(database.prepare("SELECT state FROM patchbot_items WHERE id = 'fresh-2'").get()?.["state"], "posted");
  assert.equal(database.prepare("SELECT state, result_ref FROM patchbot_items WHERE id = 'legacy-01'").get()?.["state"], "pending");
  assert.equal(database.prepare("SELECT state, result_ref FROM patchbot_items WHERE id = 'legacy-01'").get()?.["result_ref"], null);
  assert.equal(database.prepare("SELECT state FROM patchbot_items WHERE id = 'legacy-urgent'").get()?.["state"], "pending");
  assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes('"patchbot_legacy_review"')));

  insertPendingItem(database, "fresh-3", "2026-10-03T19:03:00.000Z", "Fresh 3");
  await runEffect(env, runPatchbot(env, "2026-10-03T22:40:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.deepEqual(postedTitles, ["Fresh 1", "Fresh 2", "Fresh 3"], "later polls keep delivering fresh items and never post legacy items");
  assert.equal(database.prepare("SELECT state FROM patchbot_items WHERE id = 'legacy-26'").get()?.["state"], "posted", "legacy item beyond the first batch rotates in and recovers without resending");
  assert.equal(database.prepare("SELECT result_ref FROM patchbot_items WHERE id = 'legacy-26'").get()?.["result_ref"], `${dayThread}:700000000000000026`);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'patchbot:legacy-26'").get()?.["n"], 0);

  const remainingLegacy = database.prepare("SELECT COUNT(*) AS n FROM patchbot_items p JOIN post_once_attempts a ON a.job_key = 'patchbot:' || p.id AND a.origin = 'legacy' WHERE p.state = 'pending' AND p.result_ref IS NULL").get()?.["n"];
  assert.equal(remainingLegacy, 26, "all 26 unmatched legacy items remain pending and legacy for review");
});
