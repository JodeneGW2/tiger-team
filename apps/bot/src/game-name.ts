export const NO_CHARACTER = "no character linked";

export function characterName(character: string | null | undefined): string | null {
  const trimmed = character?.trim() ?? "";

  return trimmed === "" ? null : trimmed;
}

export function gameNames(discord: string, character: string | null | undefined) {
  const linked = characterName(character);
  const alias = discord.trim();

  return { name: linked ?? NO_CHARACTER, character: linked, discord: alias === "" || alias === linked ? undefined : alias };
}

export function postName(discord: string, character: string | null | undefined): string {
  return characterName(character) ?? `${NO_CHARACTER} (${discord.trim()})`;
}
