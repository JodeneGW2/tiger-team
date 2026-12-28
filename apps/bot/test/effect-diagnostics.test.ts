import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";

import { Schema } from "effect";

const root = path.resolve(import.meta.dirname, "../../..");

const PackageJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    scripts: Schema.Struct({
      "typecheck:effect": Schema.String,
    }),
  }),
);

const decodePackageJson = Schema.decodeUnknownSync(PackageJsonSchema);

const directory = mkdtempSync(path.join(root, "node_modules/.effect-diagnostics-"));

after(() => rmSync(directory, { recursive: true, force: true }));

const check = (name: string, source: string, baseConfig = "tsconfig.json") => {
  writeFileSync(path.join(directory, `${name}.ts`), source);
  writeFileSync(
    path.join(directory, `${name}.json`),
    JSON.stringify({ extends: path.join(root, baseConfig), include: [`${name}.ts`] }),
  );

  return spawnSync(
    process.execPath,
    [path.join(root, "node_modules/@effect/tsgo/dist/effect-tsgo.cjs"), "tsrs", "--noEmit", "-p", path.join(directory, `${name}.json`)],
    { cwd: root, encoding: "utf8" },
  );
};

test("effect-tsgo fails on a floating Effect with the root compiler options", () => {
  const result = check("floating", 'import { Effect } from "effect";\n\nEffect.log("dropped");\n');

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /floating\.ts\(3,1\): error TS\d+: .*effect\(floatingEffect\)/u);
});

test("effect-tsgo passes a used Effect with the root compiler options", () => {
  const result = check("used", 'import { Effect } from "effect";\n\nexport const logged = Effect.log("kept");\n');

  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("effect-tsgo fails on a floating Effect with the agent workspace tsconfig", () => {
  const result = check(
    "agent-floating",
    'import { Effect } from "effect";\n\nEffect.log("dropped");\n',
    "apps/agent/tsconfig.json",
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /agent-floating\.ts\(3,1\): error TS\d+: .*effect\(floatingEffect\)/u);
});

test("effect-tsgo fails on a floating Effect with the tiger lint workspace tsconfig", () => {
  const result = check(
    "tiger-floating",
    'import { Effect } from "effect";\n\nEffect.log("dropped");\n',
    "tools/oxlint/tiger/tsconfig.json",
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /tiger-floating\.ts\(3,1\): error TS\d+: .*effect\(floatingEffect\)/u);
});

test("package.json typecheck:effect runs effect-tsgo on root, agent, and tiger lint tsconfigs", () => {
  const pkg = decodePackageJson(readFileSync(path.join(root, "package.json"), "utf8"));
  const command = pkg.scripts["typecheck:effect"];

  assert.match(command, /-p tsconfig\.json\b/u);
  assert.match(command, /-p apps\/agent\/tsconfig\.json\b/u);
  assert.match(command, /-p tools\/oxlint\/tiger\/tsconfig\.json\b/u);
});
