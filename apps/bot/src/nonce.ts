import { sha256Hex } from "@tiger/core/crypto";

export async function nonceFor(key: string): Promise<string> {
  return (await sha256Hex(key)).slice(0, 24);
}
