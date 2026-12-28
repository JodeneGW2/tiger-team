import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventPerformanceRuntime } from "./events-performance-runtime.ts";
import { decodeEventInputStripped } from "../src/events-domain.ts";

const dungeon = { description: "Synthetic run", startsAt: "2026-11-15T00:00:00.000Z",
  endsAt: "2026-11-15T01:00:00.000Z", timeZone: "America/Chicago", reminder: false };

describe("event actions", { concurrency: 4 }, () => {
  test("a current guild member creates and manages their own fixed dungeon without officer access", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 0 });

    const input = { ...dungeon, title: "Member dungeon" };

    try {
      const created = await fixture.requestWrite("/events/api/dungeons", JSON.stringify(input), "POST", "member-create-12345678");

      assert.equal(created.status, 201);
      assert.ok(created.event);
      assert.equal(created.event.creatorId, "400000000000000001");
      assert.equal(created.event.createThread, true);
      assert.equal(created.permissionReads, 6);
      const current = await fixture.request("/events/api/bootstrap");

      assert.equal(current.bootstrap?.session.canManage, false);

      const edited = await fixture.requestWrite(`/events/api/dungeons/${created.event.id}`,
        JSON.stringify({ ...input, title: "Member changed the run", expectedVersion: created.event.version }), "PATCH");

      assert.equal(edited.status, 200);
      assert.equal(edited.event?.title, "Member changed the run");
      const published = await fixture.requestWrite(`/events/api/events/${created.event.id}/publish`, "{}");

      assert.equal(published.status, 403, "organizing a dungeon does not grant event publishing rights");
      const advanced = await fixture.requestWrite(`/events/api/events/${created.event.id}`, JSON.stringify({ expectedVersion: edited.event?.version }), "PATCH");

      assert.equal(advanced.status, 403, "the member uses the fixed dungeon editor, not advanced event settings");

      const forged = await fixture.requestWrite(`/events/api/dungeons/${created.event.id}`,
        JSON.stringify({ ...input, expectedVersion: edited.event?.version, creatorId: "400000000000000003" }), "PATCH");

      assert.equal(forged.status, 400);
      const cancelled = await fixture.requestWrite(`/events/api/events/${created.event.id}/cancel`, "{}");

      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.event?.status, "cancelled");
    } finally { await fixture.runtime.dispose(); }
  });

  test("native signup and withdrawal replies contain the saved roster", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 1 });

    try {
      const joined = await fixture.requestWrite("/events/api/events/0000000000000000/signup", JSON.stringify({ optionId: "tank" }));

      assert.equal(joined.status, 200);
      assert.ok(joined.event);
      assert.equal(joined.event.attendees.length, 8);
      assert.equal(joined.event.attendees.find(attendee => attendee.memberId === "400000000000000001")?.status, "waiting");
      const saved = await fixture.request("/events/api/events/0000000000000000");

      assert.equal(saved.status, 200);
      assert.deepEqual(saved.event?.attendees, joined.event.attendees);
      const withdrawn = await fixture.requestWrite("/events/api/events/0000000000000000/signup", JSON.stringify({ optionId: null }));

      assert.equal(withdrawn.status, 200);
      assert.ok(withdrawn.event);
      assert.equal(withdrawn.event.attendees.length, 7);
      assert.equal(withdrawn.event.attendees.some(attendee => attendee.memberId === "400000000000000001"), false);
      fixture.hideChannel();
      const refused = await fixture.requestWrite("/events/api/events/0000000000000000/signup", JSON.stringify({ optionId: "dps" }));

      assert.equal(refused.status, 404);
      assert.equal(refused.event, null);
    } finally { await fixture.runtime.dispose(); }
  });

  test("native create edit and cancel replies contain the saved run after the organizer loses officer access", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 0, officer: true });

    const input = { ...dungeon, title: "Fixture dungeon" };

    try {
      const created = await fixture.requestWrite("/events/api/dungeons", JSON.stringify(input), "POST", "native-create-12345678");

      assert.equal(created.status, 201);
      assert.ok(created.event);
      assert.equal(created.event.title, input.title);
      assert.equal(created.event.createThread, true);
      assert.equal(created.permissionReads, 6);

      const edited = await fixture.requestWrite(`/events/api/dungeons/${created.event.id}`,
        JSON.stringify({ ...input, title: "Changed fixture dungeon", expectedVersion: created.event.version }), "PATCH");

      assert.equal(edited.status, 200);
      assert.equal(edited.event?.title, "Changed fixture dungeon");
      const cancelled = await fixture.requestWrite(`/events/api/events/${created.event.id}/cancel`, "{}");

      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.event?.status, "cancelled");
      fixture.loseOfficerRole();
      const memberRun = await fixture.requestWrite("/events/api/dungeons", JSON.stringify(input), "POST", "native-create-87654321");

      assert.equal(memberRun.status, 201);
      assert.equal(memberRun.event?.creatorId, created.event.creatorId);
    } finally { await fixture.runtime.dispose(); }
  });

  test("native member dungeon retries check current membership channel and bot access after an earlier success", async () => {
    await Promise.all(["membership", "channel", "bot", "thread"].map(async loss => {
      const fixture = await eventPerformanceRuntime({ rows: 0 });

      const input = { ...dungeon, title: "Fixture dungeon" };

      const key = "native-revocation-12345678";

      try {
        const current = await fixture.request("/events/api/bootstrap");

        assert.ok(current.bootstrap);
        const created = await fixture.requestWrite("/events/api/dungeons", JSON.stringify(input), "POST", key);

        assert.equal(created.status, 201);

        if (loss === "membership") fixture.revokeMembership();
        else if (loss === "bot") fixture.loseBotPosting();
        else if (loss === "thread") fixture.loseBotThreads();
        else fixture.hideChannel();

        const refused = await fixture.runtime.dispatchFetch("https://events.example/events/api/dungeons", {
          method: "POST", body: JSON.stringify(input), headers: {
            Cookie: `tt_event_session=${"b".repeat(32)}`, Origin: "https://events.example", "Content-Type": "application/json",
            "X-CSRF-Token": current.bootstrap.session.csrfToken, "Idempotency-Key": key,
          },
        });

        assert.equal(refused.status, loss === "channel" || loss === "bot" ? 409 : 403);
        assert.equal(refused.headers.get("Cache-Control"), "private, no-store");
        const database = await fixture.runtime.getD1Database("DB");
        const count = await database.prepare("SELECT count(*) AS total FROM event_index").first<{ readonly total: number }>();

        assert.equal(count?.total, 1);
      } finally { await fixture.runtime.dispose(); }
    }));
  });

  test("members cannot change another organizer's run while officers can manage it", async () => {
    const input = { ...dungeon, title: "Changed by another member", expectedVersion: 1 };

    await Promise.all([false, true].map(async officer => {
      const fixture = await eventPerformanceRuntime({ rows: 1, officer, memberId: "400000000000000003" });

      try {
        const before = await fixture.request("/events/api/events/0000000000000000");
        const edited = await fixture.requestWrite("/events/api/dungeons/0000000000000000", JSON.stringify({ ...input, expectedVersion: before.event?.version }), "PATCH");

        assert.equal(edited.status, officer ? 200 : 403);
        const cancelled = await fixture.requestWrite("/events/api/events/0000000000000000/cancel", "{}");

        assert.equal(cancelled.status, officer ? 200 : 403);
        const after = await fixture.request("/events/api/events/0000000000000000");

        if (!officer) assert.deepEqual(after.event, before.event);
        else assert.equal(after.event?.status, "cancelled");
      } finally { await fixture.runtime.dispose(); }
    }));
  });

  test("member dungeon creation does not grant generic event or preset administration", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 1 });

    try {
      const before = await fixture.request("/events/api/events/0000000000000000");

      assert.ok(before.event);
      const input = decodeEventInputStripped({ ...before.event, kind: "general" });
      const general = await fixture.requestWrite("/events/api/events", JSON.stringify(input), "POST", "member-general-12345678");

      assert.equal(general.status, 403);

      for (const endpoint of ["channels", "roles", "presets"]) {
        assert.equal((await fixture.request(`/events/api/${endpoint}`)).status, 403);
      }
    } finally { await fixture.runtime.dispose(); }
  });

  test("an organizer without officer access cannot manage a general event they created", async () => {
    const fixture = await eventPerformanceRuntime({ rows: 1, officer: true });

    try {
      const existing = await fixture.request("/events/api/events/0000000000000000");

      assert.ok(existing.event);
      const input = decodeEventInputStripped({ ...existing.event, kind: "general" });
      const created = await fixture.requestWrite("/events/api/events", JSON.stringify(input), "POST", "former-officer-12345678");

      assert.equal(created.status, 201);
      assert.ok(created.event);
      fixture.loseOfficerRole();

      const details = { title: "Not an officer change", description: input.description, startsAt: input.startsAt,
        endsAt: input.endsAt, timeZone: input.timeZone, expectedVersion: created.event.version };

      assert.equal((await fixture.requestWrite(`/events/api/dungeons/${created.event.id}`, JSON.stringify(details), "PATCH")).status, 403);
      assert.equal((await fixture.requestWrite(`/events/api/events/${created.event.id}`, JSON.stringify({ ...input, expectedVersion: created.event.version }), "PATCH")).status, 403);
      assert.equal((await fixture.requestWrite(`/events/api/events/${created.event.id}/cancel`, "{}")).status, 403);
      assert.deepEqual((await fixture.request(`/events/api/events/${created.event.id}`)).event, created.event);
    } finally { await fixture.runtime.dispose(); }
  });
});
