export function rosterAbsences<T extends { blocked: string | null }>(players: readonly T[], optional: boolean) {
  return {
    away: players.filter(player => player.blocked === "Away" || (!optional && player.blocked === "Signed out")),
    withdrawn: optional ? players.filter(player => player.blocked === "Signed out") : [],
  };
}
