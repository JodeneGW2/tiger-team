import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const decodeManifest = Schema.decodeUnknownSync(Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }));

const repoRoot = join(import.meta.dirname, "../../..");

test("workspace scripts select the pinned compiler by path and never by command name", () => {
  const manifests = ["apps", "packages"].flatMap(group => readdirSync(join(repoRoot, group)).map(name => join(repoRoot, group, name, "package.json"))).filter(path => existsSync(path));

  const bare = [join(repoRoot, "package.json"), ...manifests].flatMap(path => Object.entries(decodeManifest(JSON.parse(readFileSync(path, "utf8"))).scripts ?? {}).filter(([, command]) => /(?:^|[\s&;|])tsc(?:\s|$)/u.test(command)).map(([name]) => `${path}:${name}`));

  assert.deepEqual(bare, []);
});
