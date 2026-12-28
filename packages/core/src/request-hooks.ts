import { Hex } from "effect/encoding";

export async function signRequestHook(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`)));

  return Hex.encode(bytes);
}

export async function readRequestHook(request: Request, secret: string, now: string): Promise<string | null> {
  const timestamp = request.headers.get("x-hook-timestamp") ?? "";
  const signature = request.headers.get("x-hook-signature") ?? "";

  if (!/^\d{10}$/u.test(timestamp) || !/^[a-f0-9]{64}$/u.test(signature) || Math.abs(Date.parse(now) - Number(timestamp) * 1_000) > 300_000) return null;

  const reader = request.body?.getReader();

  if (reader === undefined) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;

  for (;;) {
    const next = await reader.read();

    if (next.done) break;
    length += next.value.byteLength;

    if (length > 32_768) {
      await reader.cancel();

      return null;
    }

    chunks.push(next.value);
  }

  const bytes = new Uint8Array(length);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = Uint8Array.from(signature.match(/../gu) ?? [], byte => parseInt(byte, 16));
  const prefix = new TextEncoder().encode(`${timestamp}.`);
  const data = new Uint8Array(prefix.length + length);
  data.set(prefix);
  data.set(bytes, prefix.length);

  if (!await crypto.subtle.verify("HMAC", key, signed, data)) return null;

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
