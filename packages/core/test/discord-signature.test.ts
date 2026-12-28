import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DISCORD_SIGNATURE_WINDOW_SECONDS,
  verifyDiscordSignature,
} from "../src/discord/signature.ts";

const encoder = new TextEncoder();

const nowSeconds = 1_800_000_000;

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function signedRequest(body: string, timestamp = nowSeconds) {
  const keys = await globalThis.crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  );

  const publicKey = hex(await globalThis.crypto.subtle.exportKey("raw", keys.publicKey));
  const timestampHeader = String(timestamp);

  const signature = await globalThis.crypto.subtle.sign(
    { name: "Ed25519" },
    keys.privateKey,
    encoder.encode(`${timestampHeader}${body}`),
  );

  return {
    rawBody: body,
    publicKey,
    headers: new Headers({
      "X-Signature-Ed25519": hex(signature),
      "X-Signature-Timestamp": timestampHeader,
    }),
  };
}

test("accepts a valid Discord Ed25519 signature", async () => {
  const request = await signedRequest('{"type":1}');

  assert.equal(
    await verifyDiscordSignature({ ...request, nowSeconds }),
    true,
  );
});

test("rejects a malformed signature header before verification", async () => {
  const request = await signedRequest('{"type":1}');
  request.headers.set("X-Signature-Ed25519", "not-hex");

  assert.equal(
    await verifyDiscordSignature({ ...request, nowSeconds }),
    false,
  );
});

test("rejects a timestamp outside the five-minute window", async () => {
  const staleTimestamp = nowSeconds - DISCORD_SIGNATURE_WINDOW_SECONDS - 1;
  const request = await signedRequest('{"type":1}', staleTimestamp);

  assert.equal(
    await verifyDiscordSignature({ ...request, nowSeconds }),
    false,
  );
});

test("rejects a body changed after signing", async () => {
  const request = await signedRequest('{"type":1}');

  assert.equal(
    await verifyDiscordSignature({ ...request, rawBody: '{"type":2}', nowSeconds }),
    false,
  );
});
