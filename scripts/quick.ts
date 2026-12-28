import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { changedPaths } from "./test-affected.ts";

export interface QuickOptions {
  readonly root: string;
  readonly base: string;
  readonly files: readonly string[];
  readonly typecheck: boolean;
}

export interface StepResult {
  readonly name: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly output: string;
}

export interface QuickReport {
  readonly ok: boolean;
  readonly files: readonly string[];
  readonly lintFiles: readonly string[];
  readonly suppressionFiles: readonly string[];
  readonly steps: readonly StepResult[];
  readonly totalMs: number;
}

export interface RelevantFiles {
  readonly lintFiles: readonly string[];
  readonly suppressionFiles: readonly string[];
}

export interface ScopedDiff {
  readonly diff: string;
  readonly heads: ReadonlyMap<string, string>;
  readonly baseLabel: string;
}

const DEFAULT_BASE = "main@origin";

const TOOL_ROOT = fileURLToPath(new URL("../", import.meta.url));

const LINT_FILE = /\.(?:[cm]?[jt]sx?|astro)$/u;

const SUPPRESSION_CONFIG_FILE =
  /(?:^|\/)(?:oxlint\.config\.[cm]?[jt]s|\.oxlintrc\.json|tsconfig[^/]*\.json)$|^tools\/oxlint\/tiger\/config\.ts$/u;

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function toPosixPath(value: string): string {
  return value.split(sep).join(posix.sep);
}

export function normalizeCandidatePaths(
  root: string,
  rawPaths: readonly string[],
): string[] {
  const seen = new Set<string>();

  for (const raw of rawPaths) {
    if (raw === "") continue;

    const relativePath = isAbsolute(raw) ? relative(root, raw) : raw;
    const normalized = posix.normalize(toPosixPath(relativePath)).replace(/^\.\//u, "");

    if (
      normalized === "" ||
      normalized === "." ||
      normalized === ".." ||
      normalized.startsWith("../")
    ) {
      continue;
    }

    seen.add(normalized);
  }

  return [...seen].toSorted();
}

export function filterRelevantFiles(files: readonly string[]): RelevantFiles {
  const lintFiles: string[] = [];
  const suppressionFiles: string[] = [];

  for (const file of files) {
    const isLintable = LINT_FILE.test(file);

    if (isLintable) {
      lintFiles.push(file);
    }

    if (isLintable || SUPPRESSION_CONFIG_FILE.test(file)) {
      suppressionFiles.push(file);
    }
  }

  return { lintFiles, suppressionFiles };
}

export function parseQuickArgs(
  argv: readonly string[],
  defaultRoot: string = TOOL_ROOT,
): QuickOptions {
  let root = defaultRoot;
  let base = DEFAULT_BASE;
  let typecheck = false;
  let positionalOnly = false;
  const files: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === undefined) continue;

    if (positionalOnly) {
      files.push(arg);
      continue;
    }

    if (arg === "--") {
      positionalOnly = true;
      continue;
    }

    if (arg === "--typecheck") {
      typecheck = true;
      continue;
    }

    if (arg === "--base" || arg.startsWith("--base=")) {
      const value = arg === "--base" ? argv[index + 1] : arg.slice("--base=".length);

      if (value === undefined || value === "") {
        throw new Error("Missing value for --base.");
      }

      base = value;

      if (arg === "--base") index += 1;
      continue;
    }

    if (arg === "--root" || arg.startsWith("--root=")) {
      const value = arg === "--root" ? argv[index + 1] : arg.slice("--root=".length);

      if (value === undefined || value === "") {
        throw new Error("Missing value for --root.");
      }

      root = resolve(defaultRoot, value);

      if (arg === "--root") index += 1;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    files.push(arg);
  }

  return { root, base, files, typecheck };
}

interface CommandTextResult {
  readonly ok: boolean;
  readonly stdout: string;
}

function runSyncText(
  cwd: string,
  command: string,
  args: readonly string[],
): CommandTextResult {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });

  if (result.error !== undefined || result.status !== 0) {
    return { ok: false, stdout: "" };
  }

  return { ok: true, stdout: result.stdout ?? "" };
}

export function discoverChangedFiles(root: string, base: string = DEFAULT_BASE): string[] {
  if (existsSync(join(root, ".jj"))) {
    const primary = runSyncText(root, "jj", ["--no-pager", "diff", "--summary", "-r", `${base}..@`]);

    if (primary.ok) {
      return changedPaths(primary.stdout);
    }

    const parent = runSyncText(root, "jj", ["--no-pager", "diff", "--summary", "-r", "@-..@"]);

    if (parent.ok) {
      return changedPaths(parent.stdout);
    }
  }

  const found = new Set<string>();
  const hasHead = runSyncText(root, "git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);

  if (hasHead.ok) {
    const gitBase = resolveGitDiffBase(root, base);

    if (gitBase !== undefined) {
      const committedDiff = runSyncText(root, "git", ["diff", "--name-only", `${gitBase.commit}...HEAD`]);

      if (committedDiff.ok) {
        for (const line of committedDiff.stdout.split("\n")) {
          if (line !== "") found.add(line);
        }
      }
    }
  }

  const trackedDiff = hasHead.ok
    ? runSyncText(root, "git", ["diff", "--name-only", "HEAD"])
    : runSyncText(root, "git", ["diff", "--cached", "--name-only"]);

  if (trackedDiff.ok) {
    for (const line of trackedDiff.stdout.split("\n")) {
      if (line !== "") found.add(line);
    }
  }

  const untracked = runSyncText(root, "git", ["ls-files", "--others", "--exclude-standard"]);

  if (untracked.ok) {
    for (const line of untracked.stdout.split("\n")) {
      if (line !== "") found.add(line);
    }
  }

  return [...found].toSorted();
}

function toGitBaseCandidate(base: string): string {
  const atIndex = base.indexOf("@");

  if (atIndex === -1) return base;

  const branch = base.slice(0, atIndex);
  const remote = base.slice(atIndex + 1);

  return remote === "" ? branch : `${remote}/${branch}`;
}

function resolveGitDiffBase(
  root: string,
  base: string,
): { readonly commit: string; readonly label: string } | undefined {
  const hasHead = runSyncText(root, "git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);

  if (!hasHead.ok) {
    return undefined;
  }

  const headSha = hasHead.stdout.trim();
  const candidate = toGitBaseCandidate(base);
  const resolvedBase = runSyncText(root, "git", ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);

  if (resolvedBase.ok) {
    const mergeBase = runSyncText(root, "git", ["merge-base", resolvedBase.stdout.trim(), headSha]);

    if (mergeBase.ok && mergeBase.stdout.trim() !== "") {
      return { commit: mergeBase.stdout.trim(), label: candidate };
    }
  }

  return { commit: headSha, label: "HEAD" };
}

function synthesizeAddedFileDiff(file: string, content: string): string {
  const rawLines = content.split("\n");
  const lines = content.endsWith("\n") ? rawLines.slice(0, -1) : rawLines;

  if (lines.length === 0) {
    return "";
  }

  const body = lines.map((line) => `+${line}`).join("\n");

  return `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

export function buildScopedDiff(
  root: string,
  files: readonly string[],
  base: string = DEFAULT_BASE,
): ScopedDiff {
  const gitBase = resolveGitDiffBase(root, base);
  const chunks: string[] = [];
  const covered = new Set<string>();

  if (gitBase !== undefined) {
    const diffRun = runSyncText(root, "git", [
      "--no-optional-locks",
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--find-renames",
      gitBase.commit,
      "--",
      ...files,
    ]);

    if (diffRun.ok && diffRun.stdout !== "") {
      chunks.push(diffRun.stdout);
    }

    const trackedAtBase = runSyncText(root, "git", [
      "--no-optional-locks",
      "ls-tree",
      "-r",
      "--name-only",
      gitBase.commit,
      "--",
      ...files,
    ]);

    if (trackedAtBase.ok) {
      for (const line of trackedAtBase.stdout.split("\n")) {
        if (line !== "") covered.add(line);
      }
    }
  }

  const heads = new Map<string, string>();

  for (const file of files) {
    const fullPath = join(root, file);

    if (!existsSync(fullPath)) continue;

    const text = readFileSync(fullPath, "utf8");

    if (SUPPRESSION_CONFIG_FILE.test(file)) {
      heads.set(file, text);
    }

    if (!covered.has(file) && !chunks.some((chunk) => chunk.includes(`+++ b/${file}\n`))) {
      const synthetic = synthesizeAddedFileDiff(file, text);

      if (synthetic !== "") chunks.push(synthetic);
    }
  }

  return {
    diff: chunks.join("\n"),
    heads,
    baseLabel: gitBase?.label ?? "working-tree",
  };
}

function spawnStep(
  name: string,
  cwd: string,
  command: string,
  args: readonly string[],
): Promise<StepResult> {
  const started = performance.now();

  return new Promise((resolveStep) => {
    const child = spawn(command, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: string[] = [];

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      chunks.push(chunk);
    });
    child.on("error", (error: Error) => {
      resolveStep({
        name,
        ok: false,
        durationMs: Math.round(performance.now() - started),
        output: error.message,
      });
    });
    child.on("close", (code: number | null) => {
      resolveStep({
        name,
        ok: code === 0,
        durationMs: Math.round(performance.now() - started),
        output: chunks.join("").trim(),
      });
    });
  });
}

function runRatchetStep(root: string, lintFiles: readonly string[]): Promise<StepResult> {
  const ratchetScript = join(TOOL_ROOT, "tools/oxlint/tiger/ratchet.ts");
  const args = [ratchetScript, "--deny-warnings", "--root", root];

  if (!existsSync(join(root, "oxlint.config.ts"))) {
    args.push("--config", join(TOOL_ROOT, "oxlint.config.ts"));
  }

  if (!existsSync(join(root, "tools/oxlint/tiger/baseline.json"))) {
    args.push("--baseline", join(TOOL_ROOT, "tools/oxlint/tiger/baseline.json"));
  }

  args.push(...lintFiles);

  return spawnStep("ratchet", root, process.execPath, args);
}

async function runSuppressionsStep(
  root: string,
  suppressionFiles: readonly string[],
  base: string,
): Promise<StepResult> {
  const started = performance.now();
  const scoped = buildScopedDiff(root, suppressionFiles, base);

  if (scoped.diff === "") {
    return {
      name: "suppressions",
      ok: true,
      durationMs: Math.round(performance.now() - started),
      output: "",
    };
  }

  const { findSuppressions, renderSummary } = await import("../tools/oxlint/tiger/check-suppressions.ts");
  const findings = findSuppressions(scoped.diff, scoped.heads);
  const ok = findings.length === 0;

  return {
    name: "suppressions",
    ok,
    durationMs: Math.round(performance.now() - started),
    output: ok ? "" : renderSummary(findings, scoped.baseLabel).trim(),
  };
}

export function worktreeBuildInfoPath(root: string): string {
  const canonicalRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const hash = createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 12);

  return join(root, "node_modules", ".cache", `tiger-quick-${hash}.tsbuildinfo`);
}

function runTypecheckStep(root: string): Promise<StepResult> {
  const buildInfoPath = worktreeBuildInfoPath(root);
  const cacheDir = join(root, "node_modules", ".cache");

  mkdirSync(cacheDir, { recursive: true });

  const tscBin = existsSync(join(root, "node_modules/typescript-compiler/bin/tsc"))
    ? join(root, "node_modules/typescript-compiler/bin/tsc")
    : join(TOOL_ROOT, "node_modules/typescript-compiler/bin/tsc");

  return spawnStep("typecheck", root, process.execPath, [
    tscBin,
    "--noEmit",
    "--incremental",
    "--tsBuildInfoFile",
    buildInfoPath,
  ]);
}

export async function runQuick(options: QuickOptions): Promise<QuickReport> {
  const totalStart = performance.now();

  const rawFiles =
    options.files.length > 0
      ? options.files
      : discoverChangedFiles(options.root, options.base);

  const normalized = normalizeCandidatePaths(options.root, rawFiles);
  const existing = normalized.filter((file) => existsSync(join(options.root, file)));
  const relevant = filterRelevantFiles(existing);

  if (
    relevant.lintFiles.length === 0 &&
    relevant.suppressionFiles.length === 0 &&
    !options.typecheck
  ) {
    return {
      ok: true,
      files: existing,
      lintFiles: [],
      suppressionFiles: [],
      steps: [],
      totalMs: Math.round(performance.now() - totalStart),
    };
  }

  const tasks: Promise<StepResult>[] = [];

  if (relevant.lintFiles.length > 0) {
    tasks.push(runRatchetStep(options.root, relevant.lintFiles));
  }

  if (relevant.suppressionFiles.length > 0) {
    tasks.push(runSuppressionsStep(options.root, relevant.suppressionFiles, options.base));
  }

  if (options.typecheck) {
    tasks.push(runTypecheckStep(options.root));
  }

  const steps = await Promise.all(tasks);
  const ok = steps.every((step) => step.ok);

  return {
    ok,
    files: existing,
    lintFiles: relevant.lintFiles,
    suppressionFiles: relevant.suppressionFiles,
    steps,
    totalMs: Math.round(performance.now() - totalStart),
  };
}

export function formatQuickReport(report: QuickReport): string {
  if (report.steps.length === 0) {
    return `quick: no relevant files (${report.totalMs}ms)`;
  }

  const lines: string[] = [];

  for (const step of report.steps) {
    const status = step.ok ? "ok" : "FAIL";

    lines.push(`quick: ${step.name} ${status} (${step.durationMs}ms)`);

    if (step.output !== "" && (!step.ok || step.name === "ratchet")) {
      lines.push(step.output);
    }
  }

  lines.push(`quick: ${report.ok ? "passed" : "failed"} in ${report.totalMs}ms`);

  return lines.join("\n");
}

async function main(argv: readonly string[]): Promise<number> {
  try {
    const options = parseQuickArgs(argv, TOOL_ROOT);
    const report = await runQuick(options);
    const formatted = formatQuickReport(report);

    if (report.ok) {
      console.log(formatted);
    } else {
      console.error(formatted);
    }

    return report.ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));

    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
