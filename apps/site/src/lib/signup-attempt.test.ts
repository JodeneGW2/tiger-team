import assert from "node:assert/strict";
import { test } from "node:test";
import { signupAttempts, signupResponsePolicy } from "./signup-attempt.ts";

test("uncertain replies reuse a key only for the same pending choice", async () => {
  const attempts = signupAttempts();
  const keys: string[] = [];
  const lost = async (key: string): Promise<never> => { keys.push(key); throw new TypeError("offline"); };

  const send = async (eventId: string, optionId: string | null): Promise<void> => {
    await assert.rejects(attempts.run(eventId, optionId, lost));
  };

  await send("event-a", "tank");
  await send("event-a", "tank");
  await send("event-a", null);
  await send("event-a", "tank");
  await send("event-b", "tank");
  assert.match(keys[0] ?? "", /^[a-zA-Z0-9-]{1,80}$/u);
  assert.equal(keys[0], keys[1]);
  assert.equal(new Set([keys[1], keys[2], keys[3], keys[4]]).size, 4);
});

test("confirmed results, refusals, and session changes end an attempt", async () => {
  const attempts = signupAttempts();
  const keys: string[] = [];
  const lost = async (key: string): Promise<never> => { keys.push(key); throw new Error("lost"); };

  const choice = () => attempts.run("event-a", "tank", lost);

  await assert.rejects(choice());
  await attempts.run("event-a", "tank", async key => { keys.push(key);

    return "ok"; });
  await assert.rejects(choice());
  await assert.rejects(attempts.run("event-a", "tank", async (key, refused) => { keys.push(key); refused(); throw new Error("refused"); }));
  await assert.rejects(choice());
  attempts.clear();
  await assert.rejects(choice());
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
  assert.equal(keys[2], keys[3]);
  assert.notEqual(keys[3], keys[4]);
  assert.notEqual(keys[4], keys[5]);
});

test("uncertain HTTP responses retain the signup attempt and session", () => {
  for (const status of [503, 500, 408]) {
    assert.deepEqual(signupResponsePolicy(new Response(null, { status })), { refused: false, clearSession: false }, String(status));
  }
});

test("definite refusals and lost sessions retain their policy", () => {
  for (const status of [400, 404, 409, 429]) {
    assert.deepEqual(signupResponsePolicy(new Response(null, { status })), { refused: true, clearSession: false });
  }

  for (const status of [401, 403]) {
    assert.deepEqual(signupResponsePolicy(new Response(null, { status })), { refused: true, clearSession: true });
  }
});
