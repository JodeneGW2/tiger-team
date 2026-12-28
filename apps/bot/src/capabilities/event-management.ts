interface RunKind {
  readonly kind: "general" | "raid" | "dungeon" | "battleground";
  readonly unofficial?: boolean;
}

export function isMemberRun(event: RunKind): boolean {
  return event.kind === "dungeon" || event.kind === "battleground" || event.kind === "raid" && event.unofficial === true;
}

export function canManageRun(
  actor: { readonly memberId: string; readonly canManage: boolean },
  event: RunKind & { readonly creatorId: string },
): boolean {
  return actor.canManage || isMemberRun(event) && event.creatorId === actor.memberId;
}
