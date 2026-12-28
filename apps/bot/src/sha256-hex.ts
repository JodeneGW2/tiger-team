import { Hex } from "effect/encoding";

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

  return Hex.encode(digest);
}
