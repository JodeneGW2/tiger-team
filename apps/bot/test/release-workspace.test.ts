import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { requireReleaseWorkspace } from "../scripts/release-workspace.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "tiger-release-workspace-"));
  const root = join(directory, "release");
  const old = join(directory, "old");

  for (const checkout of [root, old]) {
    for (const context of ["apps/bot", "apps/site"]) {
      mkdirSync(join(checkout, context), { recursive: true });
      writeFileSync(join(checkout, context, "package.json"), '{"type":"module"}');
    }

    for (const [name, entry] of [["core", "src/data/crews.ts"], ["ui", "src/page.ts"]]) {
      assert.ok(name && entry);
      const packageRoot = join(checkout, "packages", name);
      mkdirSync(join(packageRoot, "src/data"), { recursive: true });
      writeFileSync(join(packageRoot, entry), `export const checkout = ${JSON.stringify(checkout)};`);
      writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: `@tiger/${name}`, exports: { [name === "core" ? "./crews" : "."]: `./${entry}` } }));
    }
  }

  mkdirSync(join(old, "node_modules/@tiger"), { recursive: true });

  for (const name of ["core", "ui"]) symlinkSync(`../../packages/${name}`, join(old, "node_modules/@tiger", name));

  return { directory, root, old };
}

test("copied dependencies keep workspace imports in the release checkout", t => {
  const current = fixture();
  t.after(() => rmSync(current.directory, { recursive: true, force: true }));
  cpSync(join(current.old, "node_modules"), join(current.root, "node_modules"), { recursive: true, verbatimSymlinks: true });
  requireReleaseWorkspace(current.root);
});

test("a shared dependency directory cannot make a release import an older checkout", t => {
  const current = fixture();
  t.after(() => rmSync(current.directory, { recursive: true, force: true }));
  symlinkSync(join(current.old, "node_modules"), join(current.root, "node_modules"));
  assert.throws(() => requireReleaseWorkspace(current.root), /core\/crews resolves outside this checkout from apps\/bot/u);
});

test("a site-local dependency cannot shadow the reviewed source", t => {
  const current = fixture();
  t.after(() => rmSync(current.directory, { recursive: true, force: true }));
  cpSync(join(current.old, "node_modules"), join(current.root, "node_modules"), { recursive: true, verbatimSymlinks: true });
  mkdirSync(join(current.root, "apps/site/node_modules/@tiger"), { recursive: true });
  symlinkSync(join(current.old, "packages/ui"), join(current.root, "apps/site/node_modules/@tiger/ui"));
  assert.throws(() => requireReleaseWorkspace(current.root), /ui resolves outside this checkout from apps\/site/u);
});

test("the deploy launcher refuses stale workspace imports before running Alchemy", t => {
  const current = fixture();
  t.after(() => rmSync(current.directory, { recursive: true, force: true }));
  const scripts = join(current.root, "apps/bot/scripts");
  mkdirSync(scripts, { recursive: true });

  for (const name of ["deploy.sh", "release-workspace.ts"]) {
    writeFileSync(join(scripts, name), readFileSync(new URL(`../scripts/${name}`, import.meta.url)));
  }

  writeFileSync(join(scripts, "release-guard.ts"), "export {};");
  mkdirSync(join(current.old, "node_modules/alchemy/bin"), { recursive: true });
  const marker = join(current.directory, "alchemy-called");
  writeFileSync(join(current.old, "node_modules/alchemy/bin/cli.js"), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');`);
  symlinkSync(join(current.old, "node_modules"), join(current.root, "node_modules"));
  const result = spawnSync("bash", [join(scripts, "deploy.sh")], { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "true", CLOUDFLARE_API_TOKEN: "synthetic-release-token", NODE_USE_ENV_PROXY: "0" } });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Production release refused:.*resolves outside this checkout/u);
  assert.equal(existsSync(marker), false, "the external deploy CLI must never run");
});
