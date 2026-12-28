import { migrate, migrateBefore } from "./core/migrations.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runChangelog, T, fakeDiscord, setup, CHANNEL, decodeBody } from "./changelog-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, DISCORD_POST_MARKER_PREFIX, withHiddenMarker, type DiscordMessage } from "@tiger/core/discord";
import { SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import type { Release } from "../src/release-notes.ts";

const RELEASES: readonly Release[] = [
  { version: "1.1.0", date: "2026-11-02", added: ["You can pin a message."] },
  { version: "1.0.0", date: "2026-10-26", added: ["You can ask a question."] },
];

function fixture() {
  return { ...setup(), ...fakeDiscord() };
}

test("concurrent runs post each release once", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  await Promise.all([0, 0, 1, 2].map(minute => runChangelog(f.env, T(minute), withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), RELEASES)));

  assert.equal(f.messages.length, 2);
  assert.equal(f.pins.length, 2);
});

test("an accepted post with a lost response is recovered", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  let lost = false;

  const transport: typeof fetch = async (input, init) => {
    const response = await f.transport(input, init);

    if (init?.method === "POST" && !lost) {
      lost = true;
      throw new TypeError("connection closed after acceptance");
    }

    return response;
  };

  await assert.rejects(runChangelog(f.env, T(0), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), RELEASES.slice(1)));
  await runChangelog(f.env, T(5), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), RELEASES.slice(1));

  assert.equal(f.messages.length, 1);
  assert.equal(f.pins.length, 1);
});

for (const status of [403, 404]) {
  test(`HTTP ${status} leaves no release record and a later run can post`, async t => {
    const f = fixture();
    t.after(() => f.database.close());
    const denied: typeof fetch = async () => Response.json({ message: "unavailable" }, { status });

    await assert.rejects(runChangelog(f.env, T(0), withDiscordGlobalLimit(denied, createDiscordGlobalLimit()), RELEASES.slice(1)));
    assert.equal(f.messages.length, 0);
    assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'bot_changelog:*'").get()?.["n"], 0);

    await runChangelog(f.env, T(5), withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), RELEASES.slice(1));
    assert.equal(f.messages.length, 1);
  });
}

test("a failed pin of an old release does not stop a new release post", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const noPins: typeof fetch = async (input, init) => init?.method === "PUT"
    ? Response.json({ code: 30003, message: "Maximum number of pins reached" }, { status: 400 })
    : f.transport(input, init);

  await assert.rejects(runChangelog(f.env, T(0), withDiscordGlobalLimit(noPins, createDiscordGlobalLimit()), RELEASES.slice(1)));
  await assert.rejects(runChangelog(f.env, T(5), withDiscordGlobalLimit(noPins, createDiscordGlobalLimit()), RELEASES));

  assert.equal(f.messages.length, 2, "both releases must be posted while pin retries remain pending");
  assert.match(f.messages[1]?.content ?? "", /1\.1\.0/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'bot_changelog_pinned:*'").get()?.["n"], 0);

  await runChangelog(f.env, T(10), withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), RELEASES);
  await runChangelog(f.env, T(15), withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), RELEASES);

  assert.equal(f.messages.length, 2);
  assert.equal(f.pins.length, 2, "each pending pin is retried once after permission returns");
});

const BOT_ID = "100000000000000001";

function openUpgradedDatabase(seedBefore169?: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(":memory:");

  const remaining = migrateBefore(database, "169_post_once_attempts.sql");
  seedBefore169?.(database);
  migrate(database, remaining);

  return {
    database,
    env: {
      DB: new SqliteD1(database),
      DISCORD_APPLICATION_ID: BOT_ID,
      DISCORD_GUILD_ID: "200000000000000001",
      DISCORD_BOT_TOKEN: "test",
      DISCORD_CHANGELOG_CHANNEL_ID: CHANNEL,
    },
  };
}

function claimLegacyWorkerRun(database: DatabaseSync, now: string): number {
  const value = JSON.stringify({ run: now, until: new Date(Date.parse(now) + 4 * 60_000).toISOString() });

  const result = database.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('bot_changelog_run', ?, ?, 'maintenance')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE json_extract(settings.value, '$.run') <> json_extract(excluded.value, '$.run')
      AND json_extract(settings.value, '$.until') <= json_extract(excluded.value, '$.run')
  `).run(value, now);

  return Number(result.changes);
}

function buriedChannel() {
  const buried = withHiddenMarker({ content: "buried 2.34.60" }, `${DISCORD_POST_MARKER_PREFIX}changelog:2.34.60`);
  const history: DiscordMessage[] = [{ id: "700000000000000001", channel_id: CHANNEL, author: { id: BOT_ID }, content: buried.content }];

  for (let i = 0; i < 30; i++) {
    history.push({ id: String(700_000_000_000_000_002n + BigInt(i)), channel_id: CHANNEL, author: { id: "200000000000000002" }, content: "noise" });
  }

  const posts: string[] = [];
  const pins: string[] = [];
  let reads = 0;
  let nextId = 700_000_000_000_000_900n;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (method === "GET") {
      reads += 1;
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "25");

      const page = after === null
        ? [...history].reverse().slice(0, limit)
        : history.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse();

      return Response.json(page);
    }

    if (method === "PUT") {
      pins.push(url.pathname.split("/").at(-1) ?? "");

      return new Response(null, { status: 204 });
    }

    const { content } = decodeBody(JSON.parse(String(init?.body)));
    const id = String(++nextId);
    const created: DiscordMessage = { id, channel_id: CHANNEL, author: { id: BOT_ID }, content };
    history.push(created);
    posts.push(content);

    return Response.json(created);
  };

  return { posts, pins, transport, readCount: () => reads };
}

function settingValue(database: DatabaseSync, key: string): string | null {
  const row = database.prepare("SELECT value FROM settings WHERE key = ?").get(key);

  return row === undefined ? null : String(row["value"]);
}

test("a buried post from a legacy Worker run after migration 169 and 181 is recovered without duplication", async t => {
  const { database, env } = openUpgradedDatabase(db => {
    assert.equal(claimLegacyWorkerRun(db, "2026-12-16T05:55:00.000Z"), 1);
  });

  t.after(() => database.close());

  assert.equal(claimLegacyWorkerRun(database, "2026-12-16T06:00:00.000Z"), 1, "legacy Worker claim succeeds after migrations");
  const channel = buriedChannel();

  await runChangelog(env, "2026-12-16T06:05:00.000Z", withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), [
    { version: "2.34.61", date: "2026-12-16", added: ["You can review new notes."] },
    { version: "2.34.60", date: "2026-12-16", added: ["You can inspect old notes."] },
  ]);

  assert.equal(channel.posts.length, 1, "2.34.60 must recover from full history and only 2.34.61 may post");
  assert.match(channel.posts[0] ?? "", /2\.34\.61/u);
  assert.equal(settingValue(database, "bot_changelog:2.34.60"), `${CHANNEL}:700000000000000001`);
  assert.equal(settingValue(database, "bot_changelog_pinned:2.34.60"), `${CHANNEL}:700000000000000001`);
});

test("a buried post from a legacy Worker run without a pre-169 run row is recovered without duplication", async t => {
  const { database, env } = openUpgradedDatabase();
  t.after(() => database.close());

  assert.equal(claimLegacyWorkerRun(database, "2026-12-16T06:00:00.000Z"), 1);
  const channel = buriedChannel();

  await runChangelog(env, "2026-12-16T06:05:00.000Z", withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), [
    { version: "2.34.60", date: "2026-12-16", added: ["You can inspect old notes."] },
  ]);

  assert.equal(channel.posts.length, 0, "buried legacy post must be recovered when no pre-169 run existed");
  assert.equal(settingValue(database, "bot_changelog:2.34.60"), `${CHANNEL}:700000000000000001`);
});

test("an unconfirmed legacy release is skipped with an alert without blocking newer releases", async t => {
  const { database, env } = openUpgradedDatabase(db => {
    assert.equal(claimLegacyWorkerRun(db, "2026-12-16T12:00:00.000Z"), 1);
  });

  t.after(() => database.close());

  const warnings = t.mock.method(console, "warn", () => {});
  const channel = buriedChannel();

  const releases: readonly Release[] = [
    { version: "2.34.61", date: "2026-12-17", added: ["You can view new notes."] },
    { version: "2.34.60", date: "2026-12-16", added: ["You can inspect old notes."] },
    { version: "1.2.0", date: "2026-10-28", added: ["You can read an older note."] },
  ];

  await runChangelog(env, "2026-12-16T12:05:00.000Z", withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), releases);

  assert.equal(channel.posts.length, 1, "only the new release posts when 1.2.0 is absent and 2.34.60 is buried");
  assert.match(channel.posts[0] ?? "", /2\.34\.61/u);
  assert.equal(settingValue(database, "bot_changelog:1.2.0"), null);
  assert.equal(settingValue(database, "bot_changelog_pinned:1.2.0"), null);
  assert.equal(settingValue(database, "bot_changelog_unconfirmed:1.2.0"), "legacy_unconfirmed");
  assert.equal(settingValue(database, "bot_changelog:2.34.60"), `${CHANNEL}:700000000000000001`);
  assert.equal(settingValue(database, "bot_changelog_pinned:2.34.60"), `${CHANNEL}:700000000000000001`);
  assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes('"legacy_unconfirmed"') && String(call.arguments[0]).includes('"1.2.0"')));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = 'changelog-legacy-unconfirmed:1.2.0'").get()?.["n"], 1);

  const readsBeforeRetry = channel.readCount();
  await runChangelog(env, "2026-12-16T12:10:00.000Z", withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), releases);
  assert.equal(channel.readCount(), readsBeforeRetry, "recorded unconfirmed legacy release is not scanned again on later ticks");
  assert.equal(channel.posts.length, 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = 'changelog-legacy-unconfirmed:1.2.0'").get()?.["n"], 1);

  database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('bot_changelog:1.2.0', ?, ?, 'maintenance')")
    .run(`${CHANNEL}:700000000000000077`, "2026-12-16T12:12:00.000Z");
  await runChangelog(env, "2026-12-16T12:15:00.000Z", withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), releases);
  assert.equal(settingValue(database, "bot_changelog_pinned:1.2.0"), `${CHANNEL}:700000000000000077`, "a late receipt for an unconfirmed release still gets pinned");
});

test("legacy recovery state persists after a read failure and after a rollback claim", async t => {
  const { database, env } = openUpgradedDatabase(db => {
    assert.equal(claimLegacyWorkerRun(db, "2026-12-16T12:00:00.000Z"), 1);
  });

  t.after(() => database.close());

  const channel = buriedChannel();
  let failRead = true;

  const flaky: typeof fetch = async (input, init) => {
    if ((init?.method ?? "GET") === "GET" && failRead) {
      failRead = false;

      return Response.json({ message: "unavailable" }, { status: 403 });
    }

    return channel.transport(input, init);
  };

  const target: readonly Release[] = [{ version: "2.34.60", date: "2026-12-16", added: ["You can inspect old notes."] }];
  await assert.rejects(runChangelog(env, "2026-12-16T12:05:00.000Z", withDiscordGlobalLimit(flaky, createDiscordGlobalLimit()), target));
  assert.equal(settingValue(database, "bot_changelog_unconfirmed:2.34.60"), null);

  await runChangelog(env, "2026-12-16T12:10:00.000Z", withDiscordGlobalLimit(flaky, createDiscordGlobalLimit()), target);
  assert.equal(channel.posts.length, 0, "second tick keeps legacy state and recovers the buried post");
  assert.equal(settingValue(database, "bot_changelog:2.34.60"), `${CHANNEL}:700000000000000001`);

  const fresh = openUpgradedDatabase();
  t.after(() => fresh.database.close());

  await runChangelog(fresh.env, "2026-12-16T12:00:00.000Z", withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), [{ version: "2.34.61", date: "2026-12-16", added: ["New."] }]);
  assert.equal(claimLegacyWorkerRun(fresh.database, "2026-12-16T12:05:00.000Z"), 1);
  await runChangelog(fresh.env, "2026-12-16T12:10:00.000Z", withDiscordGlobalLimit(channel.transport, createDiscordGlobalLimit()), target);
  assert.equal(channel.posts.length, 1, "rollback claim by 4711e306 re-enables legacy recovery for 2.34.60");
  assert.equal(settingValue(fresh.database, "bot_changelog:2.34.60"), `${CHANNEL}:700000000000000001`);
});
