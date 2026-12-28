import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { positiveInt, strictFields } from "./schema.ts";
import { signRequestHook } from "./request-hooks.ts";

const snowflake = Schema.String.check(Schema.isPattern(/^\d{17,20}$/u));

export const runClaims = Schema.Struct({
  v: Schema.Literal(1),
  requester: snowflake,
  guild: snowflake,
  channel: snowflake,
  dm: Schema.Boolean,
  run: snowflake,
  exp: positiveInt,
});

const decodeRunClaimsSync = Schema.decodeUnknownSync(runClaims, strictFields);

const decodeRunClaimsOption = Schema.decodeUnknownOption(runClaims, strictFields);

export type RunClaims = typeof runClaims.Type;

export const RUN_TOKEN_SECONDS = 15 * 60;

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

function toBase64Url(text: string): string {
  return btoa(String.fromCharCode(...bytesOf(text))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64Url(text: string): string | null {
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));

    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

function sameSignature(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;

  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);

  return difference === 0;
}

export async function signRunToken(secret: string, claims: RunClaims): Promise<string> {
  const json = JSON.stringify(decodeRunClaimsSync(claims));

  return `${toBase64Url(json)}.${await signRequestHook(secret, String(claims.exp), json)}`;
}

export async function verifyRunToken(secret: string, token: string, nowMs: number): Promise<RunClaims | null> {
  const match = /^([A-Za-z0-9_-]{20,2048})\.([a-f0-9]{64})$/u.exec(token);

  if (match === null) return null;
  const json = fromBase64Url(match[1] ?? "");

  if (json === null) return null;

  const claims = decodeRunClaimsOption((() => { try { return JSON.parse(json); } catch { return null; } })());

  if (Option.isNone(claims) || claims.value.exp * 1_000 <= nowMs) return null;

  return sameSignature(await signRequestHook(secret, String(claims.value.exp), json), match[2] ?? "") ? claims.value : null;
}
