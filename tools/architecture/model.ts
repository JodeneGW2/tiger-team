export const workspaceRoots = new Map([
  ["capability", "packages/capability/"],
  ["core", "packages/core/"],
  ["ui", "packages/ui/"],
  ["bot", "apps/bot/"],
  ["agent", "apps/agent/"],
  ["relay", "apps/relay/"],
  ["site", "apps/site/"],
  ["scripts", "scripts/"],
  ["architecture", "tools/architecture/"],
] as const);

export type Workspace = ReturnType<typeof classifyWorkspace>;

export type Layer =
  | "capability"
  | "core-domain"
  | "core-lifecycle"
  | "core-data"
  | "core-transport"
  | "ui"
  | "bot-entrypoint"
  | "bot-capability"
  | "bot-registry"
  | "bot-transport"
  | "bot-module"
  | "bot-domain"
  | "agent"
  | "relay"
  | "site-client"
  | "site-lib"
  | "site-server"
  | "test"
  | "tooling";

export const FENCE_RULE_IDS = [
  "workspace-boundary",
  "core-domain-transport-boundary",
  "site-client-server-boundary",
  "bot-entrypoint-isolation",
  "capability-layer-boundary",
  "no-value-import-cycle",
  "explicit-bypass-reason",
  "no-untracked-type-escape",
  "manifest-integrity",
] as const;

export type FenceRuleId = (typeof FENCE_RULE_IDS)[number];

export interface SourceInput {
  readonly path: string;
  readonly content: string;
}

export interface ImportReference {
  readonly specifier: string;
  readonly kind: "import" | "export" | "dynamic-import";
  readonly typeOnly: boolean;
  readonly names: readonly string[];
  readonly browser: boolean;
  readonly line: number;
}

interface TsBypassDirective {
  readonly kind: "ts-directive";
  readonly directive: "@ts-ignore" | "@ts-nocheck" | "@ts-expect-error";
  readonly reason: string;
  readonly line: number;
}

interface LintBypassDirective {
  readonly kind: "lint-disable";
  readonly tool: "oxlint" | "eslint";
  readonly scope: "block" | "next-line" | "line";
  readonly rules: readonly string[];
  readonly reason: string;
  readonly line: number;
}

export type BypassDirective = TsBypassDirective | LintBypassDirective;

export interface TypeEscape {
  readonly kind: "any" | "non-null" | "double-assertion" | "unreasoned-assertion";
  readonly line: number;
  readonly detail: string;
}

export interface RuntimeCall {
  readonly line: number;
  readonly name: string;
}

export interface AnalyzedModule {
  readonly path: string;
  readonly workspace: Workspace;
  readonly layer: Layer;
  readonly isProduction: boolean;
  readonly imports: readonly ImportReference[];
  readonly bypasses: readonly BypassDirective[];
  readonly typeEscapes: readonly TypeEscape[];
  readonly runtimeCalls: readonly RuntimeCall[];
  readonly objectSchemas: readonly number[];
  readonly toolLiterals: readonly number[];
}

export interface FenceViolation {
  readonly rule: FenceRuleId;
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

const CORE_TRANSPORT_FILES = new Set([
  "packages/core/src/discord-gateway.ts",
  "packages/core/src/pi-tools-client.ts",
  "packages/core/src/request-hooks.ts",
  "packages/core/src/run-token.ts",
  "packages/core/src/sentry-sink.ts",
  "packages/core/src/telemetry.ts",
]);

const BOT_TRANSPORT_FILES = new Set([
  "apps/bot/src/addon-web.ts",
  "apps/bot/src/agent-request.ts",
  "apps/bot/src/agent-tools-api.ts",
  "apps/bot/src/agent-tools.ts",
  "apps/bot/src/alert-webhook.ts",
  "apps/bot/src/application-pages.ts",
  "apps/bot/src/autocomplete.ts",
  "apps/bot/src/bot-runner.ts",
  "apps/bot/src/commands.ts",
  "apps/bot/src/discord-gateway-object.ts",
  "apps/bot/src/discord-standby.ts",
  "apps/bot/src/events-activity.ts",
  "apps/bot/src/events-object.ts",
  "apps/bot/src/events-page.ts",
  "apps/bot/src/prep-draft-workflow.ts",
  "apps/bot/src/prized-web.ts",
  "apps/bot/src/sentry-webhook.ts",
]);

export function normalizeRepoPath(rawPath: string): string {
  const slashes = rawPath.replaceAll("\\", "/").replace(/^\.\/+/u, "");
  const segments: string[] = [];

  for (const part of slashes.split("/")) {
    if (part === "" || part === ".") continue;

    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else {
        segments.push("..");
      }

      continue;
    }

    segments.push(part);
  }

  return segments.join("/");
}

export function classifyWorkspace(rawPath: string) {
  const path = normalizeRepoPath(rawPath);

  for (const [workspace, prefix] of workspaceRoots) {
    if (path.startsWith(prefix)) return workspace;
  }

  return "other" as const;
}

export const scriptExtensions = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".cjs", ".cts"] as const;

function isTestPath(path: string): boolean {
  return path.includes("/test/") || scriptExtensions.some(ext => path.endsWith(".test" + ext));
}

function isBotTransportPath(path: string): boolean {
  return BOT_TRANSPORT_FILES.has(path)
    || /^apps\/bot\/src\/[^/]+-commands\.ts$/u.test(path)
    || /^apps\/bot\/src\/command-[^/]+\.ts$/u.test(path);
}

export function isCartridgeDefinitionPath(path: string): boolean {
  return path === "apps/bot/src/cartridges/types.ts"
    || /^apps\/bot\/src\/cartridges\/[^/]+\/definition\.ts$/u.test(path);
}

export function isCartridgeRuntimePath(path: string): boolean {
  return path === "apps/bot/src/cartridges-runtime.ts"
    || /^apps\/bot\/src\/cartridges\/[^/]+\/runtime\.ts$/u.test(path);
}

export function classifyLayer(rawPath: string): Layer {
  const path = normalizeRepoPath(rawPath);

  if (isTestPath(path)) return "test";

  if (path.startsWith("packages/core/src/lifecycle/")) return "core-lifecycle";

  if (path.startsWith("packages/core/src/data/")) return "core-data";

  if (path.startsWith("packages/core/src/discord/") || CORE_TRANSPORT_FILES.has(path)) return "core-transport";

  if (path.startsWith("apps/bot/src/domain/")) return "bot-domain";

  if (path.startsWith("packages/capability/src/")) return "capability";

  if (path.startsWith("packages/core/src/")) return "core-domain";

  if (path.startsWith("packages/ui/src/")) return "ui";

  if (path === "apps/bot/src/index.ts" || path === "apps/bot/src/main.ts") return "bot-entrypoint";

  if (
    path === "apps/bot/src/agent-tool-registry.ts"
    || path === "apps/bot/src/agent-catalog.ts"
    || path === "apps/bot/src/agent-definitions.ts"
    || path === "apps/bot/src/cartridges.ts"
  ) return "bot-registry";

  if (path.startsWith("apps/bot/src/capabilities/") || isCartridgeDefinitionPath(path)) return "bot-capability";

  if (isBotTransportPath(path)) return "bot-transport";

  if (path.startsWith("apps/bot/src/")) return "bot-module";

  if (path.startsWith("apps/agent/src/")) return "agent";

  if (path.startsWith("apps/relay/src/")) return "relay";

  if (path.startsWith("apps/site/src/scripts/") || path.startsWith("apps/site/src/client/")) return "site-client";

  if (path.startsWith("apps/site/src/lib/")) return "site-lib";

  if (path.startsWith("apps/site/src/")) return "site-server";

  return "tooling";
}

export function isProductionLayer(layer: Layer): boolean {
  return layer !== "test" && layer !== "tooling";
}

export function compareViolations(left: FenceViolation, right: FenceViolation): number {
  const ruleOrder = left.rule.localeCompare(right.rule);

  if (ruleOrder !== 0) return ruleOrder;

  const pathOrder = left.path.localeCompare(right.path);

  if (pathOrder !== 0) return pathOrder;

  if (left.line !== right.line) return left.line - right.line;

  return left.message.localeCompare(right.message);
}
