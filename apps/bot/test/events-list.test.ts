import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventPerformanceRuntime } from "./events-performance-runtime.ts";

describe("native event lists", { concurrency: 3 }, () => {

  test("native event lists keep bounded start order and complete rosters with at most eight object reads in flight", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 25, objectDelay: 10 });

    try {
      const result = await fixture.request();
      assert.equal(result.status, 200);
      assert.equal(result.reads, 20);
      assert.equal(result.peak, 8);
      assert.deepEqual(result.events.map(event => event.id), Array.from({ length: 20 }, (_, index) => index.toString(16).padStart(16, "0")));
      assert.equal(result.events.every(event => event.attendees.length === 7), true);
      assert.equal(result.cacheControl, "private, no-store");
      fixture.revokeMembership();
      const refused = await fixture.request();
      assert.equal(refused.status, 403);
      assert.equal(refused.reads, 0);
    } finally { await fixture.runtime.dispose(); }
  });

  test("native event lists filter hidden index channels before reading and authoritative channels after reading", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 25, privateEvery: 5, staleChannel: "0000000000000001", objectDelay: 2 });

    try {
      const result = await fixture.request();
      assert.equal(result.status, 200);
      assert.equal(result.reads, 20);
      assert.equal(result.events.length, 19);
      assert.equal(result.events.every(event => event.channelId === "300000000000000001"), true);
      assert.equal(result.events.some(event => event.id === "0000000000000001"), false);
    } finally { await fixture.runtime.dispose(); }
  });

  test("a failed native event read refuses the whole list without returning a partial success", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 25, readFailure: "0000000000000010", objectDelay: 2 });

    try {
      const result = await fixture.request();
      assert.equal(result.status, 503);
      assert.equal(result.events.length, 0);
      assert.ok(result.peak <= 8);
      assert.equal(result.cacheControl, "private, no-store");
    } finally { await fixture.runtime.dispose(); }
  });

  test("upcoming pages skip a large known history and keep each object-read budget at 20", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 40 });

    try {
      await fixture.database.prepare("WITH RECURSIVE history(n) AS (VALUES(10000) UNION ALL SELECT n + 1 FROM history WHERE n < 11999) INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, indexed_version) SELECT printf('%016x', n), '300000000000000001', '2026-10-01T00:00:00Z', 'published', '2026-09-01T00:00:00Z', '2026-10-02T00:00:00Z', 1 FROM history").run();
      assert.equal((await fixture.database.prepare("SELECT count(*) AS count FROM event_index").first<{ count: number }>())?.count, 2040);

      const first = await fixture.request("/events/api/bootstrap");
      assert.equal(first.events.length, 20);
      assert.equal(first.reads, 20);
      assert.ok(first.nextCursor);
      const second = await fixture.request(`/events/api/events?period=upcoming&cursor=${first.nextCursor}`);
      assert.equal(second.events.length, 20);
      assert.equal(second.reads, 20);
      assert.equal(second.nextCursor, null);
      const events = [...first.events, ...second.events];
      assert.equal(new Set(events.map(event => event.id)).size, 40);
      assert.deepEqual(events.map(event => event.id), Array.from({ length: 40 }, (_, index) => index.toString(16).padStart(16, "0")));
    } finally { await fixture.runtime.dispose(); }
  });

  test("same-start pages use the ID tie breaker without missing or repeating an event", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 43, sameStart: true });

    try {
      const ids: string[] = [];
      let cursor: string | null = null;

      do {
        const result = await fixture.request(`/events/api/events?period=upcoming${cursor === null ? "" : `&cursor=${cursor}`}`);
        assert.equal(result.status, 200);
        assert.ok(result.reads <= 20);
        ids.push(...result.events.map(event => event.id));
        cursor = result.nextCursor;
      } while (cursor !== null);

      assert.deepEqual(ids, Array.from({ length: 43 }, (_, index) => index.toString(16).padStart(16, "0")));
    } finally { await fixture.runtime.dispose(); }
  });

  test("legacy unknown metadata produces bounded short pages and keeps old ongoing events", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 65, history: true, legacyIndex: true, ongoingFirst: true });

    try {
      const ids: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      let empty = 0;

      do {
        const result = await fixture.request(`/events/api/events?period=upcoming${cursor === null ? "" : `&cursor=${cursor}`}`);
        assert.equal(result.status, 200);
        assert.ok(result.reads <= 20);
        ids.push(...result.events.map(event => event.id));
        cursor = result.nextCursor;

        if (result.events.length === 0) empty++;
        assert.ok(++pages <= 4);
      } while (cursor !== null);

      assert.ok(empty > 0);
      assert.deepEqual(ids, Array.from({ length: 13 }, (_, index) => (index * 5).toString(16).padStart(16, "0")));
      const warm = await fixture.request("/events/api/bootstrap");
      assert.equal(warm.events.length, 13);
      assert.equal(warm.reads, 13);
      assert.equal(warm.nextCursor, null);
      const past = await fixture.request("/events/api/events?period=past");
      assert.equal(past.events.length, 20);
      assert.equal(past.reads, 20);
      assert.equal(past.events.every(event => Number.parseInt(event.id, 16) % 5 !== 0), true);
    } finally { await fixture.runtime.dispose(); }
  });

  test("invalid or cross-period cursors fail before object reads and revoked access stays private", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 25 });

    try {
      const first = await fixture.request();
      assert.ok(first.nextCursor);
      const cursor = first.nextCursor;
      const middle = Math.floor(cursor.length / 2);
      const tampered = cursor.slice(0, middle) + (cursor[middle] === "A" ? "B" : "A") + cursor.slice(middle + 1);

      assert.throws(() => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")), "the cursor does not expose index keys as plain JSON");

      for (const query of ["cursor=bad!", "cursor=", "cursor=" + tampered, "period=other", "period=past&cursor=" + first.nextCursor, "period=upcoming&period=past"]) {
        const result = await fixture.request(`/events/api/events?${query}`);
        assert.equal(result.status, 400);
        assert.equal(result.reads, 0);
        assert.equal(result.events.length, 0);
      }

      fixture.hideChannel();
      const hidden = await fixture.request(`/events/api/events?cursor=${first.nextCursor}`);
      assert.equal(hidden.status, 200);
      assert.equal(hidden.reads, 0);
      assert.equal(hidden.events.length, 0);
      assert.equal(hidden.nextCursor, null);
      fixture.revokeMembership();
      const refused = await fixture.request(`/events/api/events?cursor=${first.nextCursor}`);
      assert.equal(refused.status, 403);
      assert.equal(refused.reads, 0);
    } finally { await fixture.runtime.dispose(); }
  });

  test("a page cursor belongs only to the member who received it", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 25 });

    try {
      const first = await fixture.request();
      assert.ok(first.nextCursor);
      await fixture.switchMember("400000000000000099");
      const replay = await fixture.request(`/events/api/events?cursor=${first.nextCursor}`);
      assert.equal(replay.status, 400);
      assert.equal(replay.reads, 0);
      assert.equal(replay.events.length, 0);
    } finally { await fixture.runtime.dispose(); }
  });

  test("scheduled pages stay lazy and officer-only while cancelled future runs remain upcoming", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 1, officer: true });

    try {
      const created = await fixture.requestWrite("/events/api/events", JSON.stringify({
        title: "Scheduled fixture", kind: "general", channelId: "300000000000000001", status: "published",
        startsAt: "2026-11-11T00:00:00Z", endsAt: "2026-11-11T01:00:00Z", publishAt: "2026-11-10T00:00:00Z",
        timeZone: "America/Chicago", capacity: null, options: [{ id: "attend", label: "Attend", capacity: null }], reminderMinutes: [],
      }), "POST", "scheduled-page-fixture-request");

      assert.equal(created.status, 201);
      const scheduled = await fixture.request("/events/api/events?period=scheduled");
      assert.equal(scheduled.events.length, 1);
      assert.equal(scheduled.events[0]?.title, "Scheduled fixture");
      assert.equal(scheduled.reads, 1);
      const cancelled = await fixture.requestWrite("/events/api/events/0000000000000000/cancel", "{}");
      assert.equal(cancelled.status, 200);
      const upcoming = await fixture.request("/events/api/events?period=upcoming");
      assert.equal(upcoming.events.find(event => event.id === "0000000000000000")?.status, "cancelled");
      fixture.loseOfficerRole();
      const refused = await fixture.request("/events/api/events?period=scheduled");
      assert.equal(refused.events.length, 0);
      assert.equal(refused.reads, 0);
    } finally { await fixture.runtime.dispose(); }
  });
});
