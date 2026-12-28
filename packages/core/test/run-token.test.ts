import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RUN_TOKEN_SECONDS, runClaims, signRunToken, verifyRunToken, type RunClaims } from "../src/run-token.ts";
import { strictFields } from "../src/schema.ts";

const decodeRunClaims = Schema.decodeUnknownOption(runClaims, strictFields);

const SECRET = "synthetic-run-token-secret";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");

const claims = (overrides: Partial<RunClaims> = {}): RunClaims => ({
  v: 1, requester: "700000000000000001", guild: "700000000000000002", channel: "700000000000000003", dm: false, run: "700000000000000004", exp: Math.floor(NOW / 1_000) + RUN_TOKEN_SECONDS, ...overrides,
});

test("a token returns its claims until it expires", async () => {
  const token = await signRunToken(SECRET, claims());

  assert.deepEqual(await verifyRunToken(SECRET, token, NOW), claims());
  assert.equal(await verifyRunToken(SECRET, token, NOW + RUN_TOKEN_SECONDS * 1_000), null, "expired at its expiry second");
});

test("another secret, a changed claim or a changed signature gives no claims", async () => {
  const token = await signRunToken(SECRET, claims());
  const [payload = "", signature = ""] = token.split(".");
  const forged = btoa(JSON.stringify(claims({ requester: "700000000000000009" }))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

  assert.equal(await verifyRunToken("another-secret", token, NOW), null);
  assert.equal(await verifyRunToken(SECRET, `${forged}.${signature}`, NOW), null, "a claim of another requester");
  assert.equal(await verifyRunToken(SECRET, `${payload}.${"0".repeat(64)}`, NOW), null);
  assert.equal(await verifyRunToken(SECRET, `${payload}.${signature.slice(0, 63)}`, NOW), null);
  assert.equal(await verifyRunToken(SECRET, "", NOW), null);
  assert.equal(await verifyRunToken(SECRET, "not a token", NOW), null);
});

test("the signature covers the expiry, so a longer expiry does not verify", async () => {
  const token = await signRunToken(SECRET, claims());
  const [, signature = ""] = token.split(".");
  const later = btoa(JSON.stringify(claims({ exp: claims().exp + 3_600 }))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

  assert.equal(await verifyRunToken(SECRET, `${later}.${signature}`, NOW), null);
});

test("the claims accept only snowflake IDs and a version 1 shape", () => {
  assert.equal(Option.isSome(decodeRunClaims(claims({ requester: "not-an-id" }))), false);
  assert.equal(Option.isSome(decodeRunClaims({ ...claims(), extra: true })), false);
  assert.equal(Option.isSome(decodeRunClaims({ ...claims(), v: 2 })), false);
});
