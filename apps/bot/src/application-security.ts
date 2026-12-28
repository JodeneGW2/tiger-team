import * as Result from "effect/Result";
import { readBoundedText } from "./bounded-text.ts";
import { Hex } from "effect/encoding";

const encoder = new TextEncoder();

const tokenPattern = /^[a-f0-9]{32}$/;

const signaturePattern = /^[a-f0-9]{64}$/;

const maxFormBytes = 32_768;

export type SignaturePurpose = "activity-csrf" | "activity-rate" | "csrf" | "oauth" | "receipt" | "status" | "rate" | "funnel";

export function applicationToken(): string {
  return Hex.encode(crypto.getRandomValues(new Uint8Array(16)));
}

export function isApplicationToken(value: string): boolean {
  return tokenPattern.test(value);
}

export function applicationSignatures(secret: string) {
  if (secret.length < 32) {
    throw new Error("FORM_SECRET must contain at least 32 characters.");
  }

  const key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

  return {
    async sign(purpose: SignaturePurpose, value: string): Promise<string> {
      return Hex.encode(new Uint8Array(await crypto.subtle.sign("HMAC", await key, encoder.encode(`${purpose}:${value}`))));
    },
    async verify(purpose: SignaturePurpose, value: string, signature: string): Promise<boolean> {
      if (!signaturePattern.test(signature)) return false;
      const bytes = Hex.decode(signature);

      return Result.isSuccess(bytes) && crypto.subtle.verify("HMAC", await key, new Uint8Array(bytes.success), encoder.encode(`${purpose}:${value}`));
    },
  };
}

export async function applicationDigest(value: string): Promise<string> {
  return Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

export type ApplicationCookieName = "tt_draft" | "sent" | "tt_status";

export function applicationCookie(request: Request, name: ApplicationCookieName): string | null {
  let result: string | null = null;

  for (const entry of (request.headers.get("Cookie") ?? "").split(";")) {
    const field = entry.trim();

    if (field.startsWith(`${name}=`)) {
      if (result !== null) return null;
      result = field.slice(name.length + 1);
    }
  }

  return result;
}

export function setApplicationCookie(name: ApplicationCookieName, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/apply; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export type ApplicationFormResult =
  | { readonly ok: true; readonly form: URLSearchParams }
  | { readonly ok: false; readonly status: 400 | 413 | 415 };

export async function readApplicationForm(request: Request, byteLimit = maxFormBytes): Promise<ApplicationFormResult> {
  if (!Number.isSafeInteger(byteLimit) || byteLimit < maxFormBytes) return { ok: false, status: 413 };

  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim() !== "application/x-www-form-urlencoded") {
    return { ok: false, status: 415 };
  }

  if (Number(request.headers.get("Content-Length")) > byteLimit) {
    return { ok: false, status: 413 };
  }

  if (!request.body) {
    return { ok: false, status: 400 };
  }

  const reader = request.body.getReader();

  let text: string | null;

  try {
    text = await readBoundedText(reader, byteLimit, new TextDecoder("utf-8", { fatal: true }));

    if (text === null) {
      await reader.cancel();

      return { ok: false, status: 413 };
    }
  } catch {
    return { ok: false, status: 400 };
  } finally {
    reader.releaseLock();
  }

  const form = new URLSearchParams(text);
  const fields = new Set<string>();

  for (const key of form.keys()) {
    if (fields.has(key)) {
      return { ok: false, status: 400 };
    }

    fields.add(key);
  }

  return { ok: true, form };
}
