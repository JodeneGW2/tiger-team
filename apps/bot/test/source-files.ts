import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
}

export function collectTsFiles(rootDir: string, currentDir = rootDir): { readonly path: string; readonly source: string }[] {
  const collected: { readonly path: string; readonly source: string }[] = [];

  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name);

    if (entry.isDirectory()) {
      collected.push(...collectTsFiles(rootDir, full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      collected.push({ path: relative(rootDir, full).replaceAll("\\", "/"), source: readFileSync(full, "utf8") });
    }
  }

  return collected.sort((left, right) => left.path.localeCompare(right.path));
}
