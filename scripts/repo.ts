import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Repo {
  readonly files: readonly string[];
  readonly text: ReadonlyMap<string, string>;
}

export function readRepo(root: string, wanted: (file: string) => boolean): Repo {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const files = [...new Set(listed.split("\0").filter((file) => file !== "" && existsSync(join(root, file))))];
  const text = new Map<string, string>();

  for (const file of files) {
    if (wanted(file)) text.set(file, readFileSync(join(root, file), "utf8"));
  }

  return { files, text };
}
