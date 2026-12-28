import type { ExpectedCharacter } from "./stores/member-command-store.ts";
import { characterVersion } from "./stores/member-policy.ts";
import { signCommandId, verifyCommandId } from "./command-context.ts";

const key = (secret: string, requester: string, requestId: string) => `${secret}:${requester}:${requestId}`;

export async function characterReadToken(secret: string, requester: string, requestId: string, character: ExpectedCharacter): Promise<string> {
  return signCommandId("chars", "read", `${character.id}_${await characterVersion(character)}`, key(secret, requester, requestId));
}

export async function verifyCharacterReadToken(secret: string, requester: string, requestId: string, token: string): Promise<{ readonly characterId: number; readonly version: string } | null> {
  const receipt = await verifyCommandId(token, key(secret, requester, requestId));
  const match = receipt?.scope === "chars" && receipt.action === "read" ? /^(\d{1,12})_([0-9a-f]{10})$/u.exec(receipt.reference) : null;

  return match?.[1] === undefined || match[2] === undefined ? null : { characterId: Number(match[1]), version: match[2] };
}
