import * as Result from "effect/Result";
import { Base64Url, Hex } from "effect/encoding";

const encoder = new TextEncoder();

const LOWERCASE_SHA256_HEX = /^[a-f0-9]{64}$/u;

const STRICT_BASE64URL = /^[A-Za-z0-9_-]+$/u;

const toBytes = (input: string | Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> =>
  input instanceof Uint8Array ? input : encoder.encode(input);

export async function sha256Bytes(input: string | Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", toBytes(input)));
}

export async function sha256Hex(input: string | Uint8Array<ArrayBuffer>, byteLength?: number): Promise<string> {
  const digest = await sha256Bytes(input);

  return Hex.encode(byteLength === undefined ? digest : digest.subarray(0, byteLength));
}

export function importHmacSha256Key(
  secret: string,
  usages: readonly ("sign" | "verify")[],
): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [...usages]);
}

export async function hmacSha256Bytes(
  secret: string,
  input: string | Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await importHmacSha256Key(secret, ["sign"]);

  return new Uint8Array(await crypto.subtle.sign("HMAC", key, toBytes(input)));
}

export async function hmacSha256Hex(
  secret: string,
  input: string | Uint8Array<ArrayBuffer>,
): Promise<string> {
  return Hex.encode(await hmacSha256Bytes(secret, input));
}

export async function hmacSha256Base64Url(
  secret: string,
  input: string | Uint8Array<ArrayBuffer>,
): Promise<string> {
  return Base64Url.encode(await hmacSha256Bytes(secret, input));
}

export async function hmacSha256Verify(
  secret: string,
  input: string | Uint8Array<ArrayBuffer>,
  signature: Uint8Array,
): Promise<boolean> {
  const key = await importHmacSha256Key(secret, ["verify"]);

  return crypto.subtle.verify("HMAC", key, new Uint8Array(signature), toBytes(input));
}

export async function hmacSha256VerifyHex(
  secret: string,
  input: string | Uint8Array<ArrayBuffer>,
  signature: string,
): Promise<boolean> {
  if (!LOWERCASE_SHA256_HEX.test(signature)) return false;
  const decoded = Hex.decode(signature);

  return Result.isSuccess(decoded) && hmacSha256Verify(secret, input, decoded.success);
}

export function decodeBase64UrlStrict(encoded: string): Uint8Array<ArrayBuffer> | null {
  if (!STRICT_BASE64URL.test(encoded)) return null;
  const decoded = Base64Url.decode(encoded);

  if (Result.isFailure(decoded) || Base64Url.encode(decoded.success) !== encoded) return null;

  return new Uint8Array(decoded.success);
}

export async function hmacSha256VerifyBase64Url(
  secret: string,
  input: string | Uint8Array<ArrayBuffer>,
  signature: string,
): Promise<boolean> {
  const decoded = decodeBase64UrlStrict(signature);

  return decoded !== null && hmacSha256Verify(secret, input, decoded);
}
