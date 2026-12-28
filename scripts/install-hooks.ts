import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MANAGED_START = "# tiger-quick:start";

export const MANAGED_END = "# tiger-quick:end";

export const DEFAULT_HOOKS = ["pre-commit", "pre-push"] as const;

export type HookName = (typeof DEFAULT_HOOKS)[number];

export type HookAction = "create" | "update" | "unchanged" | "strip" | "remove";

export interface InstallHooksOptions {
  readonly root: string;
  readonly dryRun: boolean;
  readonly uninstall: boolean;
  readonly hooks: readonly HookName[];
}

export interface HookChange {
  readonly hook: HookName;
  readonly path: string;
  readonly action: HookAction;
}

export interface InstallHooksReport {
  readonly hooksDir: string;
  readonly dryRun: boolean;
  readonly uninstall: boolean;
  readonly changes: readonly HookChange[];
}

const TOOL_ROOT = fileURLToPath(new URL("../", import.meta.url));

const MANAGED_OWNED = "# tiger-quick:owned";

function managedBlock(owned: boolean): string {
  return [
    MANAGED_START,
    ...(owned ? [MANAGED_OWNED] : []),
    'if [ "${TIGER_QUICK_SKIP:-0}" != "1" ] && [ -f scripts/quick.ts ]; then',
    "  npm run quick || exit $?",
    "fi",
    MANAGED_END,
  ].join("\n");
}

const DEFAULT_HEADER = "#!/bin/sh\nset -e\n";

function managedRange(lines: readonly string[]): { readonly start: number; readonly end: number } | undefined {
  const start = lines.indexOf(MANAGED_START);

  if (start === -1) return undefined;

  const end = lines.indexOf(MANAGED_END, start + 1);

  if (end === -1) return undefined;

  return { start, end };
}

export interface ManagedBlockApplyResult {
  readonly next: string;
  readonly action: "create" | "update" | "unchanged";
}

export interface ManagedBlockRemoveResult {
  readonly next: string | undefined;
  readonly action: "remove" | "strip" | "unchanged";
}

export function applyManagedBlock(existing: string | undefined): ManagedBlockApplyResult {
  if (existing === undefined) {
    return {
      next: `${DEFAULT_HEADER}\n${managedBlock(true)}\n`,
      action: "create",
    };
  }

  const lines = existing.split("\n");
  const range = managedRange(lines);

  if (range !== undefined) {
    const owned = lines.slice(range.start, range.end + 1).includes(MANAGED_OWNED);
    const before = lines.slice(0, range.start);
    const after = lines.slice(range.end + 1);
    const next = [...before, ...managedBlock(owned).split("\n"), ...after].join("\n");
    const withNewline = next.endsWith("\n") ? next : `${next}\n`;

    return {
      next: withNewline,
      action: withNewline === existing ? "unchanged" : "update",
    };
  }

  const trimmed = existing.replace(/\s+$/u, "");

  if (trimmed === "") {
    return {
      next: `${managedBlock(false)}\n`,
      action: "update",
    };
  }

  const bodyLines = trimmed.split("\n");
  const hasShebang = bodyLines[0]?.startsWith("#!") === true;

  if (hasShebang) {
    const rest = bodyLines.slice(1).join("\n").replace(/^\n+/u, "");

    const next = rest === ""
      ? `${bodyLines[0]}\n\n${managedBlock(false)}\n`
      : `${bodyLines[0]}\n\n${managedBlock(false)}\n\n${rest}\n`;

    return { next, action: "update" };
  }

  return {
    next: `${managedBlock(false)}\n\n${trimmed}\n`,
    action: "update",
  };
}

export function removeManagedBlock(existing: string | undefined): ManagedBlockRemoveResult {
  if (existing === undefined) {
    return { next: undefined, action: "unchanged" };
  }

  const lines = existing.split("\n");
  const range = managedRange(lines);

  if (range === undefined) {
    return { next: existing, action: "unchanged" };
  }

  const owned = lines.slice(range.start, range.end + 1).includes(MANAGED_OWNED);
  const before = lines.slice(0, range.start);
  const after = lines.slice(range.end + 1);

  while (before.length > 0 && before[before.length - 1] === "") {
    before.pop();
  }

  while (after.length > 0 && after[0] === "") {
    after.shift();
  }

  while (after.length > 0 && after[after.length - 1] === "") {
    after.pop();
  }

  const joiner = before.length === 1 && before[0]?.startsWith("#!") === true ? "\n" : "\n\n";

  const joined =
    before.length > 0 && after.length > 0
      ? `${before.join("\n")}${joiner}${after.join("\n")}\n`
      : `${[...before, ...after].join("\n").replace(/\n*$/u, "")}\n`;

  if (owned && before.join("\n").trim() === DEFAULT_HEADER.trim() && after.length === 0) {
    return { next: undefined, action: "remove" };
  }

  return { next: joined, action: "strip" };
}

export function resolveHooksDir(root: string): string {
  const result = spawnSync("git", ["rev-parse", "--git-path", "hooks"], {
    cwd: root,
    encoding: "utf8",
  });

  if (result.error !== undefined || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr ?? "").trim();

    throw new Error(`Could not resolve Git hooks directory in ${root}. ${detail}`.trim());
  }

  const raw = (result.stdout ?? "").trim();

  if (raw === "") {
    throw new Error(`Git returned an empty hooks path in ${root}.`);
  }

  return isAbsolute(raw) ? raw : resolve(root, raw);
}

function isHookName(value: string): value is HookName {
  return value === "pre-commit" || value === "pre-push";
}

export function parseInstallHooksArgs(
  argv: readonly string[],
  defaultRoot: string = TOOL_ROOT,
): InstallHooksOptions {
  let root = defaultRoot;
  let dryRun = false;
  let uninstall = false;
  const hooks: HookName[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === undefined) continue;

    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }

    if (arg === "--uninstall") {
      uninstall = true;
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

    if (arg === "--hook" || arg.startsWith("--hook=")) {
      const value = arg === "--hook" ? argv[index + 1] : arg.slice("--hook=".length);

      if (value === undefined || !isHookName(value)) {
        throw new Error(`Unsupported hook name: ${value ?? ""}`);
      }

      if (!hooks.includes(value)) hooks.push(value);

      if (arg === "--hook") index += 1;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  return {
    root,
    dryRun,
    uninstall,
    hooks: hooks.length > 0 ? hooks : [...DEFAULT_HOOKS],
  };
}

export function installHooks(options: InstallHooksOptions): InstallHooksReport {
  const hooksDir = resolveHooksDir(options.root);
  const changes: HookChange[] = [];

  if (!options.dryRun && !options.uninstall && !existsSync(hooksDir)) {
    mkdirSync(hooksDir, { recursive: true });
  }

  for (const hook of options.hooks) {
    const hookPath = join(hooksDir, hook);
    const existing = existsSync(hookPath) ? readFileSync(hookPath, "utf8") : undefined;

    if (options.uninstall) {
      const result = removeManagedBlock(existing);

      changes.push({ hook, path: hookPath, action: result.action });

      if (options.dryRun) continue;

      if (result.action === "remove" && existsSync(hookPath)) {
        rmSync(hookPath);
      } else if (result.action === "strip" && result.next !== undefined) {
        writeFileSync(hookPath, result.next, "utf8");
      }

      continue;
    }

    const result = applyManagedBlock(existing);

    changes.push({ hook, path: hookPath, action: result.action });

    if (options.dryRun) continue;

    if (result.action !== "unchanged") {
      writeFileSync(hookPath, result.next, "utf8");
    }

    if (existsSync(hookPath)) {
      if (result.action === "create") {
        chmodSync(hookPath, 0o755);
      } else {
        const currentMode = statSync(hookPath).mode;

        chmodSync(hookPath, currentMode | 0o100);
      }
    }
  }

  return {
    hooksDir,
    dryRun: options.dryRun,
    uninstall: options.uninstall,
    changes,
  };
}

export function formatInstallHooksReport(report: InstallHooksReport): string {
  const prefix = report.dryRun ? "[dry-run] " : "";
  const lines = report.changes.map((change) => `${prefix}${change.hook}: ${change.action} (${change.path})`);

  return lines.join("\n");
}

function main(argv: readonly string[]): number {
  try {
    const options = parseInstallHooksArgs(argv, TOOL_ROOT);
    const report = installHooks(options);

    console.log(formatInstallHooksReport(report));

    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));

    return 1;
  }
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
