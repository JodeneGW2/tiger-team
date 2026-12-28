import type { Actor } from "./jobs-store.ts";

export function assertActor(actor: Actor): void {
  if (actor.member_id.length === 0) throw new Error("actor.member_id must not be empty");
}
