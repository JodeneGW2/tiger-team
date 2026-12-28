export function plain(text: string, limit: number): string {
  return text.replace(/[\r\n\t​-‏⁠]/gu, " ").replace(/[@<>*_`~\\|[\]#]/gu, "").replace(/\s+/gu, " ").trim().slice(0, limit);
}
