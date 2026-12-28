import assert from "node:assert/strict";
import { test } from "node:test";
import { eventAttempts, eventVersionBody } from "./event-request-state.ts";
import { signupResponsePolicy } from "./signup-attempt.ts";

test("publication retry survives reload without replacing cancellation", () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  eventAttempts("cancellation", storage).save({ id: "event-b", memberId: "member-a", version: 3, series: true });
  eventAttempts("publication", storage).save({ id: "event-a", memberId: "member-a", version: 7, series: false });
  const retry = eventAttempts("publication", storage).forEvent("event-a", "member-a");
  assert.deepEqual(retry, { id: "event-a", memberId: "member-a", version: 7, series: false });
  assert.equal(eventVersionBody(retry?.version ?? 0), '{"expectedVersion":7}');
  assert.equal(eventAttempts("cancellation", storage).forEvent("event-b", "member-a")?.series, true);
});

test("publication keeps an ambiguous attempt and clears it on refusal or account change", () => {
  const blocked = () => { throw new Error("Storage unavailable"); };

  const attempts = eventAttempts("publication", { getItem: blocked, setItem: blocked, removeItem: blocked });
  const saved = { id: "event-a", memberId: "member-a", version: 7, series: false };

  attempts.save(saved);
  const unavailable = signupResponsePolicy(new Response(null, { status: 503 }));
  assert.equal(unavailable.clearSession, false);
  assert.equal(unavailable.refused, false);
  assert.deepEqual(attempts.forEvent("event-a", "member-a"), saved);

  if (signupResponsePolicy(new Response(null, { status: 409 })).refused) attempts.clear();
  assert.equal(attempts.forEvent("event-a", "member-a"), null);
  attempts.save(saved);
  attempts.checkMember("member-b");
  assert.equal(attempts.forEvent("event-a", "member-a"), null);
});

test("ambiguous cancellation survives reload for the same account and event", () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const first = eventAttempts("cancellation", storage);
  first.save({ id: "event-a", memberId: "member-a", version: 7, series: false });
  const reloaded = eventAttempts("cancellation", storage);
  assert.deepEqual(reloaded.forEvent("event-a", "member-a"), { id: "event-a", memberId: "member-a", version: 7, series: false });
  assert.equal(reloaded.forEvent("event-a", "member-b"), null);
  assert.equal(reloaded.forEvent("event-a", "member-a"), null);
  first.save({ id: "event-a", memberId: "member-a", version: 7, series: false });
  const switched = eventAttempts("cancellation", storage);

  assert.equal(switched.forEvent("event-b", "member-a"), null);
  assert.equal(eventAttempts("cancellation", storage).forEvent("event-a", "member-a"), null);
});

test("event requests carry the confirmed version; series cancellation remains empty", () => {
  assert.equal(eventVersionBody(7, false), '{"expectedVersion":7}');
  assert.equal(eventVersionBody(7, true), '{}');
});

test("a blocked storage API still permits a retry in the open detail", () => {
  const blocked = () => { throw new Error("Storage unavailable"); };

  const attempt = eventAttempts("cancellation", { getItem: blocked, setItem: blocked, removeItem: blocked });
  const saved = { id: "event-a", memberId: "member-a", version: 7, series: false };

  attempt.save(saved);
  assert.deepEqual(attempt.forEvent(saved.id, saved.memberId), saved);
  attempt.clear();
  assert.equal(attempt.forEvent(saved.id, saved.memberId), null);
});

test("an account switch clears the retry even when the new account opens no event", () => {
  const attempts = eventAttempts("cancellation");

  attempts.save({ id: "event-a", memberId: "member-a", version: 7, series: false });
  attempts.checkMember("member-b");
  assert.equal(attempts.forEvent("event-a", "member-a"), null);
});
