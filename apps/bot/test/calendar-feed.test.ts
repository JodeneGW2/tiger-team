import assert from "node:assert/strict";
import { test } from "node:test";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { calendarToken, prepareCalendarFeed } from "../src/calendar.ts";
import { runPrepared } from "./run-effect.ts";

const SECRET = "calendar-test-secret";

const NOW = "2026-12-01T12:00:00.000Z";

const MEMBER = "100000000000000001";

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  const counted = countD1(d1);

  return { database, counted, env: { DB: counted, FORM_SECRET: SECRET, DISCORD_GUILD_ID: "200000000000000001", DISCORD_RAID_CHANNEL_ID: "300000000000000002" } };
}

test("a calendar link with a bad token answers 404 and reads no store", async t => {
  const { database, counted, env } = fixture();
  t.after(() => database.close());
  const forged = await calendarToken(MEMBER, "other-secret");

  const measured = await counted.measure(() => runPrepared(env, prepareCalendarFeed(new Request(`https://tiger.test/calendar/${forged}.ics`), env, NOW)));

  assert.equal(measured.value.status, 404);
  assert.equal(measured.value.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(measured.counts, { statements: 0, batches: 0 });
});

test("a calendar link with a good token for an unknown member reads the store and answers 404", async t => {
  const { database, counted, env } = fixture();
  t.after(() => database.close());
  const token = await calendarToken(MEMBER, SECRET);
  const verify = t.mock.method(crypto.subtle, "verify");

  const measured = await counted.measure(() => runPrepared(env, prepareCalendarFeed(new Request(`https://tiger.test/calendar/${token}.ics`), env, NOW)));

  assert.equal(measured.value.status, 404);
  assert.equal(measured.value.headers.get("Cache-Control"), "private, no-store");
  assert.ok(measured.counts.statements >= 1);
  assert.equal(verify.mock.callCount(), 1, "the token is verified once");
});
