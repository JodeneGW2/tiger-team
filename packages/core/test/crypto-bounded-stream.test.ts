import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { readBoundedBytes, readBoundedText, readStreamBytes, readStreamText } from "../src/bounded-stream.ts";
import {
  decodeBase64UrlStrict,
  hmacSha256Base64Url,
  hmacSha256Hex,
  hmacSha256VerifyBase64Url,
  hmacSha256VerifyHex,
  sha256Bytes,
  sha256Hex,
} from "../src/crypto.ts";

const SECRET = "synthetic-test-secret-with-at-least-32-chars";

function streamFromChunks(chunks: readonly Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let index = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index];

      if (next === undefined) {
        controller.close();

        return;
      }

      index += 1;
      controller.enqueue(next);
    },
    cancel() {
      onCancel?.();
    },
  });
}

test("sha256Hex and sha256Bytes match node:crypto for UTF-8 and binary inputs", async () => {
  assert.equal(await sha256Hex(""), createHash("sha256").update("").digest("hex"));
  assert.equal(await sha256Hex("tiger-team:é"), createHash("sha256").update("tiger-team:é").digest("hex"));
  assert.equal(await sha256Hex("tiger-team:é", 8), createHash("sha256").update("tiger-team:é").digest("hex").slice(0, 16));

  const raw = new Uint8Array([0, 1, 254, 255]);

  assert.equal(await sha256Hex(raw, 12), createHash("sha256").update(raw).digest("hex").slice(0, 24));
  assert.equal((await sha256Bytes(raw)).byteLength, 32);
});

test("HMAC-SHA256 hex and Base64Url helpers enforce strict alphabets and constant-time verification", async () => {
  const hexSig = await hmacSha256Hex(SECRET, "domain:payload");

  assert.equal(hexSig, createHmac("sha256", SECRET).update("domain:payload").digest("hex"));
  assert.equal(await hmacSha256VerifyHex(SECRET, "domain:payload", hexSig), true);
  assert.equal(await hmacSha256VerifyHex(SECRET, "domain:other", hexSig), false);
  assert.equal(await hmacSha256VerifyHex("other-secret-that-is-also-32-chars-long", "domain:payload", hexSig), false);
  assert.equal(await hmacSha256VerifyHex(SECRET, "domain:payload", hexSig.toUpperCase()), false);
  assert.equal(await hmacSha256VerifyHex(SECRET, "domain:payload", hexSig.slice(0, 62)), false);

  const b64Sig = await hmacSha256Base64Url(SECRET, "domain:payload");

  assert.equal(await hmacSha256VerifyBase64Url(SECRET, "domain:payload", b64Sig), true);
  assert.equal(await hmacSha256VerifyBase64Url(SECRET, "domain:other", b64Sig), false);
  assert.equal(await hmacSha256VerifyBase64Url(SECRET, "domain:payload", `${b64Sig}=`), false);
  assert.equal(await hmacSha256VerifyBase64Url(SECRET, "domain:payload", `${b64Sig}\r\n`), false);

  assert.equal(decodeBase64UrlStrict("abc+def"), null);
  assert.equal(decodeBase64UrlStrict("abc/def"), null);
  assert.equal(decodeBase64UrlStrict("YWJj="), null);
  assert.deepEqual(decodeBase64UrlStrict("YWJj"), new Uint8Array([97, 98, 99]));
  assert.deepEqual(decodeBase64UrlStrict("_w"), new Uint8Array([255]));
  assert.equal(decodeBase64UrlStrict("_x"), null);

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const lastChar = b64Sig.slice(-1);
  const malleableLast = alphabet[alphabet.indexOf(lastChar) ^ 1];

  assert.ok(malleableLast !== undefined);
  assert.equal(await hmacSha256VerifyBase64Url(SECRET, "domain:payload", `${b64Sig.slice(0, -1)}${malleableLast}`), false);
});

test("readBoundedBytes and readStreamBytes enforce exact limit vs limit + 1 and cancel on overflow", async () => {
  const exact = streamFromChunks([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);

  assert.deepEqual(await readStreamBytes(exact, 4), new Uint8Array([1, 2, 3, 4]));
  assert.equal(await readStreamBytes(null, 4), null);

  let cancelled = false;
  const over = streamFromChunks([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])], () => { cancelled = true; });

  assert.equal(await readStreamBytes(over, 4), null);
  assert.equal(cancelled, true);

  let readerCancelled = false;
  const reader = streamFromChunks([new Uint8Array([1, 2, 3, 4, 5])], () => { readerCancelled = true; }).getReader();

  assert.equal(await readBoundedBytes(reader, 4), null);
  assert.equal(readerCancelled, true);
});

test("readStreamBytes copies small views out of large backing buffers and skips empty chunks", async () => {
  const limit = 4_096;
  const expected = Uint8Array.from({ length: limit }, (_, index) => index & 0xff);
  const sharedBacking = new Uint8Array(4_096);
  let step = 0;

  const reusedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const index = Math.floor(step / 2);

      if (index >= limit) {
        controller.close();

        return;
      }

      if (step % 2 === 0) {
        step += 1;
        controller.enqueue(sharedBacking.subarray(0, 0));

        return;
      }

      sharedBacking[0] = index & 0xff;
      step += 1;
      controller.enqueue(sharedBacking.subarray(0, 1));
    },
  }, { highWaterMark: 0 });

  const copied = await readStreamBytes(reusedStream, limit);

  assert.deepEqual(copied, expected);
  assert.ok(copied !== null && copied.buffer.byteLength <= limit);

  const distinctChunks: Uint8Array[] = [];

  for (let index = 0; index < limit; index += 1) {
    const backing = new Uint8Array(4_096);

    backing[0] = index & 0xff;
    distinctChunks.push(backing.subarray(0, 0));
    distinctChunks.push(backing.subarray(0, 1));
  }

  const exact = await readStreamBytes(streamFromChunks(distinctChunks), limit);

  assert.deepEqual(exact, expected);
  assert.ok(exact !== null && exact.buffer.byteLength <= limit);

  let overflowCancelled = false;
  const overBacking = new Uint8Array(4_096);

  overBacking[0] = 1;

  const overflow = await readStreamBytes(
    streamFromChunks([...distinctChunks, overBacking.subarray(0, 1)], () => { overflowCancelled = true; }),
    limit,
  );

  assert.equal(overflow, null);
  assert.equal(overflowCancelled, true);
});

test("readBoundedText and readStreamText preserve split multi-byte UTF-8 and enforce exact byte limits", async () => {
  const emojiBytes = new TextEncoder().encode("a🔥b");
  const split = streamFromChunks([emojiBytes.subarray(0, 3), emojiBytes.subarray(3)]);

  assert.equal(await readStreamText(split, emojiBytes.byteLength, new TextDecoder("utf-8", { fatal: true })), "a🔥b");

  let cancelled = false;
  const over = streamFromChunks([emojiBytes.subarray(0, 3), emojiBytes.subarray(3), new Uint8Array([33])], () => { cancelled = true; });

  assert.equal(await readStreamText(over, emojiBytes.byteLength - 1, new TextDecoder("utf-8", { fatal: true })), null);
  assert.equal(cancelled, true);

  const badUtf8 = streamFromChunks([new Uint8Array([0xff, 0xfe])]);

  await assert.rejects(
    () => readStreamText(badUtf8, 8, new TextDecoder("utf-8", { fatal: true })),
    TypeError,
  );

  const exactReader = streamFromChunks([new TextEncoder().encode("ok")]).getReader();

  assert.equal(await readBoundedText(exactReader, 2), "ok");
});
