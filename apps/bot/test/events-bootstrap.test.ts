import assert from "node:assert/strict";
import { test } from "node:test";
import { eventPerformanceRuntime } from "./events-performance-runtime.ts";

test("native bootstrap shares current access checks and returns only readable runs without shared caching", async () => {
  const fixture = await eventPerformanceRuntime({ rows: 25, privateEvery: 5, staleChannel: "0000000000000001" });

  try {
    const result = await fixture.request("/events/api/bootstrap");
    assert.equal(result.status, 200);
    assert.equal(result.discordCalls, 4);
    assert.equal(result.reads, 20);
    assert.equal(result.events.length, 19);
    assert.equal(result.events.every(event => event.channelId === "300000000000000001"), true);
    assert.equal(result.cacheControl, "private, no-store");
    assert.equal(result.vary, "Cookie");
    assert.equal(result.bootstrap?.session.canManage, false);
    assert.ok(result.bootstrap?.session.csrfToken);
    assert.deepEqual(result.bootstrap?.google, { configured: false, connected: false, disconnectPending: false, autoSyncCalendarId: null });
    fixture.hideChannel();
    const hidden = await fixture.request("/events/api/bootstrap");
    assert.equal(hidden.status, 200);
    assert.equal(hidden.events.length, 0);
    assert.equal(hidden.reads, 0);
    assert.equal(hidden.discordCalls, 4);
    fixture.revokeMembership();
    const refused = await fixture.request("/events/api/bootstrap");
    assert.equal(refused.status, 403);
    assert.equal(refused.bootstrap, null);
    assert.equal(refused.reads, 0);
  } finally { await fixture.runtime.dispose(); }
});

test("native bootstrap hides drafts when an officer loses the current officer role", async () => {
  const fixture = await eventPerformanceRuntime({ rows: 4, draftsEvery: 2, officer: true });

  try {
    const officer = await fixture.request("/events/api/bootstrap");
    assert.equal(officer.status, 200);
    assert.equal(officer.bootstrap?.session.canManage, true);
    assert.equal(officer.events.length, 2);
    const drafts = await fixture.request("/events/api/events?period=drafts");
    assert.equal(drafts.events.length, 2);
    fixture.loseOfficerRole();
    const member = await fixture.request("/events/api/bootstrap");
    assert.equal(member.status, 200);
    assert.equal(member.bootstrap?.session.canManage, false);
    assert.equal(member.events.length, 2);
    assert.equal(member.events.every(event => event.status === "published"), true);
  } finally { await fixture.runtime.dispose(); }
});

test("native bootstrap treats an unconfigured or failed optional calendar read separately from protected run reads", async () => {
  for (const google of ["disconnected", "unavailable"] as const) {
    const fixture = await eventPerformanceRuntime({ rows: 1, google });

    try {
      const result = await fixture.request("/events/api/bootstrap");
      assert.equal(result.status, 200);
      assert.equal(result.events.length, 1);
      assert.equal(result.discordCalls, 4);
      assert.deepEqual(result.bootstrap?.google, google === "unavailable" ? null : { configured: true, connected: false, disconnectPending: false, autoSyncCalendarId: null });
    } finally { await fixture.runtime.dispose(); }
  }
});

test("native bootstrap refuses unavailable membership and a failed run read without partial private data", async () => {
  const fixture = await eventPerformanceRuntime({ rows: 25, readFailure: "0000000000000010", objectDelay: 2 });

  try {
    const failed = await fixture.request("/events/api/bootstrap");
    assert.equal(failed.status, 503);
    assert.equal(failed.events.length, 0);
    assert.equal(failed.bootstrap, null);
    fixture.membershipUnavailable();
    const unavailable = await fixture.request("/events/api/bootstrap");
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.reads, 0);
    assert.equal(unavailable.bootstrap, null);
  } finally { await fixture.runtime.dispose(); }
});
