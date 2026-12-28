import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { readRepo, type Repo } from "./repo.ts";

type Runner = "node" | "vitest" | "tear";

const VITEST_TEST = /^(?:apps|packages)\/[^/]+\/test\/effect\/.+\.effect\.test\.ts$/u;

const TEAR_TEST = /^apps\/bot\/test\/tear\/[^/]+\.system\.ts$/u;

const NODE_TEST = /^(?:packages\/(?:core|ui)\/test|apps\/(?:bot|relay|agent)\/test|apps\/bot\/test\/core|apps\/site\/src\/lib|tools\/(?:oxlint\/tiger|oxlint\/anti-slop\/(?:rules|effect\/rules)|conformance\/test|lifecycle-models)|scripts)\/[^/]+\.test\.ts$/u;

const SOURCE_FILE = /\.(?:ts|tsx|mts|js|mjs)$/u;

const LITERAL = /(["'`])([^"'`\n\\$]+)\1/gu;

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"'\n]+)\1/gu;

const TEST_FILE = /(?:^|\/)test\/|\.test\.[cm]?[jt]s$/u;

const ROOTED = /^(?:apps|packages|tools|scripts|addon|docs|verify|spec|\.github)\//u;

const CATALOG_PATH = /^(?:apps\/bot\/src\/capabilities\/|apps\/bot\/src\/cartridges\/|apps\/bot\/skills\/|apps\/bot\/src\/(?:agent-definitions|cartridges)\.ts$)/u;

const CATALOG_PIN = /TOOLS_HASH|agentToolDefinitions/u;

const EVERYTHING_PATH = /^(?:package-lock\.json|tools\/vitest\.effect\.config\.ts)$/u;

const WORKSPACE = /^apps\/(?:agent|site)(?=\/)/u;

const SUITES = [
  { source: "apps/agent/", tests: "apps/agent/test/" },
  { source: "apps/site/", tests: "apps/site/src/lib/" },
] as const;

const ROOT_SCANNERS: ReadonlySet<string> = new Set(["apps/bot/test/architecture-fence.test.ts"]);

const TEAR_DIRECTORY = "apps/bot/test/tear/";

const AGENT_TYPES_TEST = "apps/bot/test/infra-contract.test.ts";

const COHERENCE_CLI = "tools/coherence/node_modules/@posthog/coherence/dist/cli.js";

const BATCH_SIZE = 40;

const BASE = "main@origin";

export function runnerOf(file: string): Runner | null {
  if (VITEST_TEST.test(file)) return "vitest";

  if (TEAR_TEST.test(file)) return "tear";

  return NODE_TEST.test(file) ? "node" : null;
}

function workspaceTargets(repo: Repo, specifier: string): string[] {
  const found: string[] = [];

  for (const [file, text] of repo.text) {
    if (!/^packages\/[^/]+\/package\.json$/u.test(file)) continue;
    const name = /"name":\s*"([^"]+)"/u.exec(text)?.[1];

    if (name === undefined || (specifier !== name && !specifier.startsWith(`${name}/`))) continue;
    found.push(file);
    const subpath = `.${specifier.slice(name.length)}`;

    for (const entry of text.matchAll(/"(\.[^"]*)":\s*"(\.\/[^"]+)"/gu)) {
      const [, key = "", target = ""] = entry;
      const star = key.indexOf("*");
      const matches = star === -1 ? key === subpath : subpath.startsWith(key.slice(0, star));

      if (!matches) continue;
      const filled = star === -1 ? target : target.replace("*", subpath.slice(star));

      found.push(posix.join(posix.dirname(file), filled));
    }
  }

  return found;
}

function pathsAt(known: ReadonlySet<string>, base: string, from: string): string[] {
  const clean = base.replace(/\/$/u, "");

  if (clean === "" || clean === ".") return ROOT_SCANNERS.has(from) ? [...known] : [];

  if (clean.startsWith("..")) return [];

  const files = [clean, `${clean}.ts`, `${clean}/index.ts`, clean.replace(/\.js$/u, ".ts")].filter((file) => known.has(file));

  if (files.length > 0) return files;

  return [...known].filter((file) => file.startsWith(`${clean}/`));
}

function targetsOf(repo: Repo, known: ReadonlySet<string>, from: string, literal: string): string[] {
  if (literal.startsWith("@tiger/")) return workspaceTargets(repo, literal);

  if (literal.startsWith(".")) {
    const beside = pathsAt(known, posix.join(posix.dirname(from), literal), from);

    return literal.startsWith("./") && ROOTED.test(literal.slice(2)) ? [...beside, ...pathsAt(known, posix.normalize(literal), from)] : beside;
  }

  return ROOTED.test(literal) ? pathsAt(known, posix.normalize(literal), from) : [];
}

export function importers(repo: Repo, changed: readonly string[] = []): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const known = new Set([...repo.files, ...changed]);

  for (const [file, text] of repo.text) {
    if (!SOURCE_FILE.test(file)) continue;

    for (const match of text.matchAll(TEST_FILE.test(file) ? LITERAL : IMPORT)) {
      for (const target of targetsOf(repo, known, file, match[2] ?? "")) {
        if (target === file) continue;
        const dependents = result.get(target) ?? new Set<string>();

        dependents.add(file);
        result.set(target, dependents);
      }
    }
  }

  return result;
}

export function affectedTests(repo: Repo, changed: readonly string[]): string[] {
  const tests = repo.files.filter((file) => runnerOf(file) !== null);

  if (changed.some((file) => EVERYTHING_PATH.test(file))) return tests;
  const reached = new Set(changed);
  const queue = [...changed];
  const by = importers(repo, changed);

  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const importer of by.get(file) ?? []) {
      if (reached.has(importer)) continue;
      reached.add(importer);
      queue.push(importer);
    }
  }

  if (changed.some((file) => CATALOG_PATH.test(file))) {
    for (const test of tests) if (CATALOG_PIN.test(repo.text.get(test) ?? "")) reached.add(test);
  }

  if ([...reached].some((file) => file.startsWith(TEAR_DIRECTORY) && runnerOf(file) === null)) {
    for (const test of tests) if (runnerOf(test) === "tear") reached.add(test);
  }

  for (const suite of SUITES) {
    if (![...reached].some((file) => file.startsWith(suite.source) && !TEST_FILE.test(file))) continue;

    for (const test of tests) if (test.startsWith(suite.tests)) reached.add(test);
  }

  return tests.filter((file) => reached.has(file)).sort();
}

function batches(files: readonly string[]): string[][] {
  const result: string[][] = [];

  for (let start = 0; start < files.length; start += BATCH_SIZE) result.push(files.slice(start, start + BATCH_SIZE));

  return result;
}

export function changedPaths(summary: string): string[] {
  const paths: string[] = [];

  for (const line of summary.split("\n")) {
    if (line === "") continue;
    const entry = line.slice(2);
    const moved = /^(.*)\{(.*) => (.*)\}(.*)$/u.exec(entry);

    if (moved === null) {
      paths.push(entry);
      continue;
    }

    const [, head = "", from = "", to = "", tail = ""] = moved;

    for (const part of [from, to]) paths.push(`${head}${part}${tail}`.replace(/\/{2,}/gu, "/").replace(/^\//u, ""));
  }

  return paths;
}

function changedFiles(root: string, base: string): string[] {
  return changedPaths(execFileSync("jj", ["diff", "--summary", "-r", `${base}..@`], { cwd: root, encoding: "utf8" }));
}

function run(cwd: string, label: string, command: readonly string[]): boolean {
  const [program = "", ...args] = command;

  console.log(`\n== ${label}`);

  return spawnSync(program, args, { cwd, stdio: "inherit" }).status === 0;
}

export function needsAgentTypes(files: readonly string[]): boolean {
  return files.includes(AGENT_TYPES_TEST);
}

export function byWorkspace(files: readonly string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();

  for (const file of files) {
    const workspace = WORKSPACE.exec(file)?.[0] ?? "";

    groups.set(workspace, [...(groups.get(workspace) ?? []), workspace === "" ? file : file.slice(workspace.length + 1)]);
  }

  return groups;
}

function main(argv: readonly string[]): number {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const baseAt = argv.indexOf("--base");
  const base = baseAt === -1 ? BASE : (argv[baseAt + 1] ?? BASE);
  const changed = changedFiles(root, base);
  const repo = readRepo(root, file => SOURCE_FILE.test(file) || /^packages\/[^/]+\/package\.json$/u.test(file));
  const chosen = affectedTests(repo, changed);
  const vitest = chosen.filter((file) => runnerOf(file) === "vitest");

  console.log(`${changed.length} files changed since ${base}. ${chosen.length} affected test files:`);

  for (const file of chosen) console.log(`  ${runnerOf(file)} ${file}`);

  if (argv.includes("--list")) return 0;
  const failed: string[] = [];
  const workers = String(Math.min(4, availableParallelism()));

  if (!existsSync(join(root, COHERENCE_CLI))) {
    console.error("\nCoherence is not installed. Run npm run setup inside nix develop, then run this command again.");
    failed.push("coherence (not installed)");
  } else if (!run(root, "coherence", ["npm", "run", "check:coherence"])) failed.push("coherence");

  if (!run(root, "workflow scripts", ["python3", "-m", "unittest", "discover", "-s", ".github/scripts", "-p", "test_*.py"])) failed.push("workflow scripts");

  if (needsAgentTypes(chosen) && !run(root, "agent types", ["npm", "run", "types", "--workspace", "@tiger/agent"])) failed.push("agent types");

  for (const [workspace, files] of byWorkspace(chosen.filter((file) => runnerOf(file) === "node"))) {
    const cwd = join(root, workspace);

    if (workspace === "apps/agent" && !run(root, "agent build", ["npm", "run", "build", "--workspace", "@tiger/agent"])) failed.push("agent build");

    for (const [index, batch] of batches(files).entries()) {
      if (!run(cwd, `node --test ${workspace || "root"} batch ${index + 1}`, [process.execPath, "--test", `--test-concurrency=${workers}`, ...batch])) failed.push(`node ${workspace || "root"} batch ${index + 1}`);
    }
  }

  for (const [index, files] of batches(vitest).entries()) {
    if (!run(root, `vitest batch ${index + 1}`, [process.execPath, "node_modules/vitest/vitest.mjs", "run", "--config", "tools/vitest.effect.config.ts", `--maxWorkers=${workers}`, ...files])) failed.push(`vitest batch ${index + 1}`);
  }

  if (chosen.some((file) => runnerOf(file) === "tear") && !run(root, "tear", ["npm", "run", "test:tear"])) failed.push("tear");

  if (failed.length > 0) console.error(`\nFailed: ${failed.join(", ")}`);
  else console.log("\nAll affected tests passed.");

  return failed.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
