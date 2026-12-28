import { sha256Hex } from "./sha256-hex.ts";

export async function nonceFor(key: string): Promise<string> {
  return (await sha256Hex(key)).slice(0, 24);
}
