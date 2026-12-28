export function gameName(text: string): string {
  return text.replace(/[^\p{L}\p{N} '’:,.-]/gu, " ").replace(/\s+/gu, " ").trim();
}

export const RECIPE_PREFIX = /^(?:recipe|pattern|plans|formula|schematic|manual|design|technique)\s*:\s*/iu;

export function recipeName(text: string): string {
  return gameName(text).replace(RECIPE_PREFIX, "");
}
