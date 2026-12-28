import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";

const COPY_LINE = /^([a-z][a-z0-9._-]*):\s?(.*)$/;

const decodeBuildFields = Schema.decodeUnknownSync(Schema.Struct({ copyFile: Schema.optional(Schema.String) }));

export function parseCopy(text: string): Map<string, string> {
  const copy = new Map<string, string>();

  for (const line of text.split("\n")) {
    const match = COPY_LINE.exec(line);

    if (match === null) {
      continue;
    }

    const key = match[1];
    const value = match[2];

    if (key === undefined || value === undefined) {
      continue;
    }

    copy.set(key, value.trim());
  }

  return copy;
}

export async function loadCopy(): Promise<Map<string, string>> {
  const { copyFile } = decodeBuildFields({ copyFile: process.env.TIGER_TEAM_SITE_COPY_FILE });

  return parseCopy(await readFile(copyFile ?? fileURLToPath(new URL("../content/site-copy.md", import.meta.url)), "utf8"));
}

export function text(copy: ReadonlyMap<string, string>, key: string): string {
  const value = copy.get(key);

  if (value === undefined && !copy.has(key)) {
    throw new Error(`Missing copy key: ${key}`);
  }

  return value ?? "";
}
