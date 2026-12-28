import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MANAGED_END,
  MANAGED_START,
  applyManagedBlock,
  installHooks,
  parseInstallHooksArgs,
  removeManagedBlock,
} from "./install-hooks.ts";
import {
  filterRelevantFiles,
  normalizeCandidatePaths,
  parseQuickArgs,
  runQuick,
  worktreeBuildInfoPath,
} from "./quick.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

function makeTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const init = spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir, encoding: "utf8" });

  assert.equal(init.status, 0, init.stderr);
  spawnSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });

  return dir;
}

test("filterRelevantFiles selects TS/JS/MJS/Astro and suppression configs only", () => {
  const relevant = filterRelevantFiles([
    "README.md",
    "addon/TigerQuartermaster/Core.lua",
    "apps/site/src/pages/index.astro",
    "oxlint.config.ts",
    "scripts/quick.ts",
    "scripts/helper.mjs",
    "tsconfig.json",
    "verify/bot.verify.json",
  ]);

  assert.deepEqual(relevant.lintFiles, [
    "apps/site/src/pages/index.astro",
    "oxlint.config.ts",
    "scripts/quick.ts",
    "scripts/helper.mjs",
  ]);
  assert.deepEqual(relevant.suppressionFiles, [
    "apps/site/src/pages/index.astro",
    "oxlint.config.ts",
    "scripts/quick.ts",
    "scripts/helper.mjs",
    "tsconfig.json",
  ]);
});

test("normalizeCandidatePaths deduplicates, sorts, and drops paths outside root", () => {
  const normalized = normalizeCandidatePaths(REPO_ROOT, [
    "./scripts/quick.ts",
    join(REPO_ROOT, "scripts/quick.ts"),
    "../outside.ts",
    "scripts/repo.ts",
  ]);

  assert.deepEqual(normalized, ["scripts/quick.ts", "scripts/repo.ts"]);
});

test("parseQuickArgs parses explicit files, --base, and --typecheck", () => {
  const parsed = parseQuickArgs(
    ["--typecheck", "--base", "origin/main", "--", "scripts/quick.ts"],
    REPO_ROOT,
  );

  assert.equal(parsed.typecheck, true);
  assert.equal(parsed.base, "origin/main");
  assert.deepEqual(parsed.files, ["scripts/quick.ts"]);
});

test("worktreeBuildInfoPath stays under node_modules/.cache and varies per worktree", () => {
  const dirA = mkdtempSync(join(tmpdir(), "tiger-wt-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "tiger-wt-b-"));

  try {
    const pathA = worktreeBuildInfoPath(dirA);
    const pathB = worktreeBuildInfoPath(dirB);

    assert.ok(pathA.startsWith(join(dirA, "node_modules", ".cache")));
    assert.ok(pathB.startsWith(join(dirB, "node_modules", ".cache")));
    assert.notEqual(pathA, pathB);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("quick exits 0 quickly when zero relevant files are passed", async () => {
  const result = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "scripts/quick.ts"), "README.md"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no relevant files/u);

  const report = await runQuick({
    root: REPO_ROOT,
    base: "main@origin",
    files: ["README.md"],
    typecheck: false,
  });

  assert.equal(report.ok, true);
  assert.equal(report.steps.length, 0);
  assert.ok(report.totalMs < 200, `expected <200ms, got ${report.totalMs}ms`);
});

test("quick passes with exit 0 on a clean file and reports warm-run timing", async (t) => {
  if (!existsSync(join(REPO_ROOT, "node_modules/typescript"))) {
    t.skip("requires installed node_modules");

    return;
  }

  const first = await runQuick({
    root: REPO_ROOT,
    base: "main@origin",
    files: ["scripts/repo.ts"],
    typecheck: false,
  });

  assert.equal(first.ok, true, JSON.stringify(first.steps));

  const warm = await runQuick({
    root: REPO_ROOT,
    base: "main@origin",
    files: ["scripts/repo.ts"],
    typecheck: false,
  });

  assert.equal(warm.ok, true, JSON.stringify(warm.steps));
  assert.ok(warm.steps.some((step) => step.name === "ratchet" && step.ok));
  assert.ok(warm.steps.some((step) => step.name === "suppressions" && step.ok));
  console.log(`quick warm-run timing: ${warm.totalMs}ms`);
});

test("quick exits non-zero on deliberate lint and suppression failures in a temporary repo", async (t) => {
  if (!existsSync(join(REPO_ROOT, "node_modules/typescript"))) {
    t.skip("requires installed node_modules");

    return;
  }

  const dir = makeTempGitRepo("tiger-quick-fail-");

  try {
    const cleanFile = join(dir, "sample.ts");

    writeFileSync(cleanFile, "export const value = 1;\n", "utf8");
    spawnSync("git", ["add", "sample.ts"], { cwd: dir });
    spawnSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });

    const lintFail = join(dir, "lint-fail.ts");

    writeFileSync(lintFail, "export const items = [1, 2].filter((n) => n > 0).map((n) => n + 1);\n", "utf8");

    const lintRun = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts/quick.ts"), "--root", dir, "lint-fail.ts"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );

    assert.notEqual(lintRun.status, 0);
    assert.match(`${lintRun.stdout}\n${lintRun.stderr}`, /ratchet FAIL/u);

    const suppressionLine = `${"/"}${"/"} @ts-ignore`;
    const suppressionFail = join(dir, "suppression-fail.ts");

    writeFileSync(suppressionFail, `${suppressionLine}\nexport const broken = 1;\n`, "utf8");

    const suppressionRun = await runQuick({
      root: dir,
      base: "HEAD",
      files: ["suppression-fail.ts"],
      typecheck: false,
    });

    assert.equal(suppressionRun.ok, false);
    assert.ok(
      suppressionRun.steps.some((step) => step.name === "suppressions" && !step.ok),
      JSON.stringify(suppressionRun.steps),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install-hooks supports --dry-run, install, idempotency, preserving existing hooks, and --uninstall", () => {
  const dir = makeTempGitRepo("tiger-hooks-test-");

  try {
    mkdirSync(join(dir, ".jj"), { recursive: true });
    const hooksDir = join(dir, ".git", "hooks");

    mkdirSync(hooksDir, { recursive: true });
    const preCommit = join(hooksDir, "pre-commit");
    const prePush = join(hooksDir, "pre-push");
    const existingPreCommit = "#!/bin/sh\necho custom-pre-commit\n";

    writeFileSync(preCommit, existingPreCommit, "utf8");
    chmodSync(preCommit, 0o755);

    const dryRun = installHooks(parseInstallHooksArgs(["--root", dir, "--dry-run"], REPO_ROOT));

    assert.equal(dryRun.dryRun, true);
    assert.deepEqual(
      dryRun.changes.map((change) => [change.hook, change.action]),
      [
        ["pre-commit", "update"],
        ["pre-push", "create"],
      ],
    );
    assert.equal(readFileSync(preCommit, "utf8"), existingPreCommit);
    assert.equal(existsSync(prePush), false);

    const firstInstall = installHooks(parseInstallHooksArgs(["--root", dir], REPO_ROOT));

    assert.deepEqual(
      firstInstall.changes.map((change) => [change.hook, change.action]),
      [
        ["pre-commit", "update"],
        ["pre-push", "create"],
      ],
    );

    const installedPreCommit = readFileSync(preCommit, "utf8");
    const installedPrePush = readFileSync(prePush, "utf8");

    assert.ok(installedPreCommit.includes("echo custom-pre-commit"));
    assert.ok(installedPreCommit.includes(MANAGED_START));
    assert.ok(installedPreCommit.includes(MANAGED_END));
    assert.ok(installedPrePush.includes("npm run quick"));
    assert.notEqual(statSync(prePush).mode & 0o111, 0);

    const secondInstall = installHooks(parseInstallHooksArgs(["--root", dir], REPO_ROOT));

    assert.deepEqual(
      secondInstall.changes.map((change) => [change.hook, change.action]),
      [
        ["pre-commit", "unchanged"],
        ["pre-push", "unchanged"],
      ],
    );
    assert.equal(readFileSync(preCommit, "utf8"), installedPreCommit);
    assert.equal(readFileSync(prePush, "utf8"), installedPrePush);

    const dryUninstall = installHooks(
      parseInstallHooksArgs(["--root", dir, "--uninstall", "--dry-run"], REPO_ROOT),
    );

    assert.deepEqual(
      dryUninstall.changes.map((change) => [change.hook, change.action]),
      [
        ["pre-commit", "strip"],
        ["pre-push", "remove"],
      ],
    );
    assert.equal(existsSync(prePush), true);

    const uninstall = installHooks(parseInstallHooksArgs(["--root", dir, "--uninstall"], REPO_ROOT));

    assert.deepEqual(
      uninstall.changes.map((change) => [change.hook, change.action]),
      [
        ["pre-commit", "strip"],
        ["pre-push", "remove"],
      ],
    );
    assert.equal(readFileSync(preCommit, "utf8"), existingPreCommit);
    assert.equal(existsSync(prePush), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyManagedBlock and removeManagedBlock handle surrounding user content cleanly", () => {
  const original = "#!/bin/sh\necho before\n";
  const applied = applyManagedBlock(original);

  assert.equal(applied.action, "update");
  const withAfter = `${applied.next}\necho after\n`;
  const removed = removeManagedBlock(withAfter);

  assert.equal(removed.action, "strip");
  assert.equal(removed.next, "#!/bin/sh\necho before\n\necho after\n");
});
