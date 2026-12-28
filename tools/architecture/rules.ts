import { builtinModules } from "node:module";
import { posix } from "node:path";
import { hasSubstantiveReason } from "./analyzer.ts";
import {
  classifyLayer,
  compareViolations,
  isCartridgeDefinitionPath,
  isCartridgeRuntimePath,
  normalizeRepoPath,
  scriptExtensions,
  workspaceRoots,
  type AnalyzedModule,
  type FenceViolation,
  type Workspace,
} from "./model.ts";

interface FenceOptions {
  readonly dependencies?: ReadonlyMap<Workspace, ReadonlySet<string>>;
  readonly packageExports?: ReadonlyMap<string, string>;
}

type Resolve = (fromPath: string, specifier: string) => string | null;

const NODE_BUILTINS = new Set(builtinModules);

function isNodeBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || NODE_BUILTINS.has(specifier);
}

const ALLOWED_SENTRY_CORE_FILES = new Set([
  "packages/core/src/sentry-sink.ts",
  "packages/core/src/telemetry.ts",
]);

const ALLOWED_LIFECYCLE_IMPORTS = new Set([
  "xstate/fsm",
  "effect/Schema",
]);

const EFFECT_ACTOR_DIR = "packages/core/src/lifecycle/actors/";

const ALLOWED_EFFECT_ACTOR_IMPORTS = new Set(["@xstate/effect", "effect"]);

function resolvePackageExport(
  specifier: string,
  packageExports: ReadonlyMap<string, string>,
): string | null {
  const exact = packageExports.get(specifier);

  if (exact !== undefined) return exact;

  for (const [pattern, target] of packageExports) {
    const star = pattern.indexOf("*");

    if (star === -1 || !target.includes("*")) continue;

    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);

    if (specifier.length < prefix.length + suffix.length) continue;

    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;

    const matched = specifier.slice(prefix.length, specifier.length - suffix.length);

    if (matched.length === 0 || matched.split("/").some(segment => segment === "" || segment === "." || segment === "..")) continue;

    return normalizeRepoPath(target.replace("*", matched));
  }

  return null;
}

const BINDING_TYPES = new Map([
  ["packages/core/src/data/d1-types.ts", new Set(["D1Database", "D1PreparedStatement"])],
  ["packages/core/src/application.ts", new Set(["ApplicationAi"])],
  ["packages/core/src/text-model.ts", new Set(["TextModelAi"])],
]);

function isServerSpecifier(specifier: string): boolean {
  return isNodeBuiltin(specifier)
    || specifier.startsWith("cloudflare:")
    || specifier.startsWith("@sentry/")
    || specifier === "astro"
    || specifier.startsWith("astro:");
}

function resolveInternalTarget(
  fromPath: string,
  specifier: string,
  moduleMap: ReadonlyMap<string, AnalyzedModule>,
): string | null {
  let rawTarget: string | null = null;

  if (specifier.startsWith(".")) {
    rawTarget = normalizeRepoPath(posix.join(posix.dirname(fromPath), specifier));
  } else if (specifier.startsWith("@/") && fromPath.startsWith("apps/site/src/")) {
    rawTarget = normalizeRepoPath(posix.join("apps/site/src", specifier.slice(2)));
  }

  if (rawTarget === null) return null;

  if (moduleMap.has(rawTarget)) return rawTarget;

  const typed = rawTarget.replace(/\.([cm]?)js(x?)$/u, ".$1ts$2");

  if (moduleMap.has(typed)) return typed;

  for (const base of [rawTarget, rawTarget + "/index"]) {
    for (const extension of scriptExtensions) {
      const candidate = base + extension;

      if (moduleMap.has(candidate)) return candidate;
    }
  }

  return rawTarget;
}

function matchesPackage(specifier: string, packageName: string): boolean {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function targetWorkspacePackage(specifier: string): Workspace | null {
  for (const [workspace, root] of workspaceRoots) {
    if ((root.startsWith("apps/") || root.startsWith("packages/")) && matchesPackage(specifier, `@tiger/${workspace}`)) return workspace;
  }

  return null;
}

function checkWorkspaceBoundary(
  mod: AnalyzedModule,
  resolve: Resolve,
  violations: FenceViolation[],
  dependencies: ReadonlySet<string> | undefined,
): void {
  if (!mod.isProduction || mod.workspace === "other") return;

  const ownPrefix = workspaceRoots.get(mod.workspace);

  const report = (line: number, message: string): void => {
    violations.push({ rule: "workspace-boundary", path: mod.path, line, message });
  };

  for (const imp of mod.imports) {
    const resolved = imp.specifier.startsWith(".") ? resolve(mod.path, imp.specifier) : null;

    if (resolved !== null && ownPrefix !== undefined && !resolved.startsWith(ownPrefix)) {
      report(imp.line, `Relative import \`${imp.specifier}\` escapes \`${ownPrefix}\` to \`${resolved}\`. Import through a workspace package export instead.`);

      continue;
    }

    const targetWorkspace = targetWorkspacePackage(imp.specifier);

    if (targetWorkspace !== null) {
      const allowed = (
        (mod.workspace === "bot" && (targetWorkspace === "core" || targetWorkspace === "ui"))
        || (mod.workspace === "agent" && targetWorkspace === "core")
        || (mod.workspace === "relay" && targetWorkspace === "core")
        || (mod.workspace === "site" && (targetWorkspace === "core" || targetWorkspace === "ui"))
        || (mod.workspace === "ui" && targetWorkspace === "core")
        || targetWorkspace === mod.workspace
      );

      const missing = dependencies !== undefined && targetWorkspace !== mod.workspace && !dependencies.has(`@tiger/${targetWorkspace}`);

      if (!allowed || missing) {
        report(imp.line, !allowed ? `Workspace \`${mod.workspace}\` must not import \`${imp.specifier}\`.` : `Declare @tiger/${targetWorkspace} in ${ownPrefix}package.json.`);
      }

      continue;
    }

    const astro = imp.specifier === "astro" || imp.specifier.startsWith("astro:");
    const worker = imp.specifier.startsWith("cloudflare:") || imp.specifier.startsWith("@sentry/");

    if (mod.workspace === "core" || mod.workspace === "capability") {
      if (isNodeBuiltin(imp.specifier) || imp.specifier.startsWith("cloudflare:") || astro) {
        report(imp.line, `${mod.workspace} module must stay runtime-agnostic and must not import \`${imp.specifier}\`.`);
      }
    } else if (mod.workspace === "ui") {
      if (isServerSpecifier(imp.specifier)) {
        report(imp.line, `UI module must stay runtime-agnostic and must not import \`${imp.specifier}\`.`);
      }
    } else if (mod.workspace === "bot") {
      if (astro) {
        report(imp.line, `Bot Worker module must not import Astro runtime \`${imp.specifier}\`.`);
      }
    } else if (mod.workspace === "agent") {
      if (isNodeBuiltin(imp.specifier) || astro) {
        report(imp.line, `Agent Worker module must not import \`${imp.specifier}\`.`);
      }
    } else if (mod.workspace === "relay") {
      if (worker || astro) {
        report(imp.line, `Relay daemon module must not import \`${imp.specifier}\`.`);
      }
    } else if (mod.workspace === "site") {
      if (worker) {
        report(imp.line, `Site module must not import Worker runtime dependency \`${imp.specifier}\`.`);
      }
    }
  }
}

function checkCoreDomainTransportBoundary(
  mod: AnalyzedModule,
  resolve: Resolve,
  violations: FenceViolation[],
): void {
  if ((mod.workspace !== "core" && mod.layer !== "core-data") || !mod.isProduction) return;

  const report = (line: number, message: string): void => {
    violations.push({ rule: "core-domain-transport-boundary", path: mod.path, line, message });
  };

  for (const imp of mod.imports) {
    if (imp.specifier.startsWith("@sentry/") && !ALLOWED_SENTRY_CORE_FILES.has(mod.path)) {
      report(imp.line, `Only telemetry and sentry-sink may import \`${imp.specifier}\` inside packages/core/src.`);

      continue;
    }

    if (mod.layer === "core-lifecycle") {
      if (ALLOWED_LIFECYCLE_IMPORTS.has(imp.specifier)) continue;

      const isActorModule = mod.path.startsWith(EFFECT_ACTOR_DIR);

      if (isActorModule && ALLOWED_EFFECT_ACTOR_IMPORTS.has(imp.specifier)) continue;

      const resolvedLifecycle = resolve(mod.path, imp.specifier);

      if (
        resolvedLifecycle !== null &&
        classifyLayer(resolvedLifecycle) === "core-lifecycle" &&
        (isActorModule || !resolvedLifecycle.startsWith(EFFECT_ACTOR_DIR))
      ) continue;

      report(imp.line, `Lifecycle module must import only \`xstate/fsm\`, \`effect/Schema\`, or another lifecycle module. Only \`lifecycle/actors/\` may also import \`@xstate/effect\` and \`effect\`, and tables must not import it (found \`${imp.specifier}\`).`);

      continue;
    }

    const resolved = resolve(mod.path, imp.specifier);

    if (resolved === null) continue;

    const targetLayer = classifyLayer(resolved);

    if (mod.layer === "core-data" && targetLayer === "core-transport") {
      report(imp.line, `Core data module must not import core transport module \`${resolved}\`.`);
    } else if (mod.path.startsWith("packages/core/src/discord/") && targetLayer === "core-data") {
      report(imp.line, `Core Discord transport module must not import persistence module \`${resolved}\`.`);
    } else if (mod.layer === "core-domain") {
      if (targetLayer === "core-transport") {
        report(imp.line, `Pure core domain module must not import core transport module \`${resolved}\`.`);
      } else if (targetLayer === "core-data" && !imp.typeOnly) {
        report(imp.line, `Pure core domain module must not value-import persistence module \`${resolved}\`.`);
      }
    }
  }
}

function isUnlistedPackageExport(specifier: string, target: string | null): boolean {
  return target === null && (matchesPackage(specifier, "@tiger/core") || matchesPackage(specifier, "@tiger/ui"));
}

function serverOnlyModules(modules: readonly AnalyzedModule[], resolve: Resolve): ReadonlyMap<string, string> {
  const via = new Map<string, string>();
  const importers = new Map<string, string[]>();

  const seed = (path: string, reason: string): void => {
    if (!via.has(path)) via.set(path, reason);
  };

  const seedByPath = (path: string): void => {
    const layer = classifyLayer(path);

    if (layer === "core-transport" || layer === "site-server") seed(path, `the ${layer} layer`);
    else if (BINDING_TYPES.has(path)) seed(path, "a D1 or AI binding type");
  };

  for (const mod of modules) {
    seedByPath(mod.path);

    for (const imp of mod.imports) {
      const target = resolve(mod.path, imp.specifier);
      const bindings = target === null ? undefined : BINDING_TYPES.get(target);

      if (target !== null && bindings !== undefined && imp.names.some(name => name === "*" || bindings.has(name))) {
        seedByPath(target);
        seed(mod.path, target);
      }

      if (imp.typeOnly) continue;

      if (isServerSpecifier(imp.specifier) || isUnlistedPackageExport(imp.specifier, target)) {
        seed(mod.path, imp.specifier);
      } else if (target !== null) {
        seedByPath(target);
        importers.set(target, [...(importers.get(target) ?? []), mod.path]);
      }
    }
  }

  for (const path of via.keys()) {
    for (const parent of importers.get(path) ?? []) seed(parent, path);
  }

  return via;
}

function checkBrowserImports(
  mod: AnalyzedModule,
  resolve: Resolve,
  serverOnly: ReadonlyMap<string, string>,
  violations: FenceViolation[],
): void {
  for (const imp of mod.imports) {
    if (!imp.browser || imp.typeOnly) continue;

    const target = resolve(mod.path, imp.specifier);
    const chain = [mod.path];

    if (isServerSpecifier(imp.specifier) || isUnlistedPackageExport(imp.specifier, target)) {
      chain.push(imp.specifier);
    } else if (target !== null && serverOnly.has(target)) {
      let step: string | undefined = target;

      while (step !== undefined && !chain.includes(step)) {
        chain.push(step);
        step = serverOnly.get(step);
      }
    }

    if (chain.length === 1) continue;

    violations.push({
      rule: "site-client-server-boundary",
      path: mod.path,
      line: imp.line,
      message: `Browser code reaches server-only code: ${chain.join(" -> ")}.`,
    });
  }
}

function checkBotEntrypointIsolation(
  mod: AnalyzedModule,
  resolve: Resolve,
  violations: FenceViolation[],
): void {
  if (mod.workspace !== "bot" || !mod.isProduction || mod.path === "apps/bot/src/main.ts") return;

  for (const imp of mod.imports) {
    const resolved = resolve(mod.path, imp.specifier);

    if (resolved === "apps/bot/src/index.ts" || resolved === "apps/bot/src/main.ts") {
      violations.push({
        rule: "bot-entrypoint-isolation",
        path: mod.path,
        line: imp.line,
        message: `Bot module must not import Worker entrypoint \`${resolved}\`. Extract shared contracts instead.`,
      });
    }
  }
}

function checkCapabilityLayerBoundary(
  mod: AnalyzedModule,
  resolve: Resolve,
  violations: FenceViolation[],
): void {
  const report = (line: number, message: string): void => {
    violations.push({ rule: "capability-layer-boundary", path: mod.path, line, message });
  };

  if (mod.layer === "bot-capability") {
    for (const { name, line } of mod.runtimeCalls) {
      const logging = name.startsWith("console.");

      if (!logging && mod.path === "apps/bot/src/capabilities/tool-call.ts") continue;

      report(line, logging ? "Send diagnostics through the service adapter."
          : name === "JSON.parse" ? "Decode stored JSON in the adapter and tool arguments in tool-call.ts."
          : "Use the shared call ID helper or pass an ID from the caller.");
    }

    for (const line of mod.objectSchemas) {
      report(line, "Generate model parameters from the capability input schema.");
    }
  } else {
    for (const line of mod.toolLiterals) {
      report(line, "Define an agent action and let the capability layer build the tool.");
    }
  }

  const isCartridgeDeclarative = mod.path === "apps/bot/src/cartridges.ts" || isCartridgeDefinitionPath(mod.path);
  const isCartridgeRuntime = isCartridgeRuntimePath(mod.path);

  if (isCartridgeRuntime) {
    for (const imp of mod.imports) {
      if (imp.specifier.startsWith("cloudflare:") || isNodeBuiltin(imp.specifier)) {
        report(imp.line, `Cartridge runtime adapter must not import host runtime \`${imp.specifier}\`.`);

        continue;
      }

      const resolved = resolve(mod.path, imp.specifier);

      if (resolved === null) continue;

      if (classifyLayer(resolved) === "bot-transport") {
        report(imp.line, `Cartridge runtime adapter must not depend on bot transport \`${resolved}\`.`);
      }
    }

    return;
  }

  if (mod.layer !== "bot-capability" && mod.layer !== "bot-registry") return;

  for (const imp of mod.imports) {
    if (imp.specifier.startsWith("cloudflare:") || imp.specifier.startsWith("@sentry/") || isNodeBuiltin(imp.specifier)) {
      report(imp.line, `Layer \`${mod.layer}\` must stay runtime-independent and must not import \`${imp.specifier}\`.`);

      continue;
    }

    if ((mod.layer === "bot-registry" || isCartridgeDeclarative) && matchesPackage(imp.specifier, "@tiger/core/discord")) {
      report(imp.line, `Agent tool registry must remain declarative and must not import \`${imp.specifier}\`.`);

      continue;
    }

    if (isCartridgeDeclarative && matchesPackage(imp.specifier, "@tiger/core/data")) {
      report(imp.line, `Declarative cartridge module must not import D1 or core data package \`${imp.specifier}\`.`);

      continue;
    }

    const resolved = resolve(mod.path, imp.specifier);

    if (resolved === null) continue;

    const target = classifyLayer(resolved);

    if (isCartridgeDeclarative && (target === "core-transport" || target === "core-data" || resolved === "apps/bot/src/stores/d1.ts")) {
      report(imp.line, `Declarative cartridge module must not import D1 or transport module \`${resolved}\`.`);

      continue;
    }

    if (isCartridgeDeclarative && isCartridgeRuntimePath(resolved)) {
      report(imp.line, `Declarative cartridge module must not depend on cartridge runtime adapter \`${resolved}\`.`);

      continue;
    }

    if ((mod.path === "apps/bot/src/cartridges.ts" || mod.path === "apps/bot/src/cartridges/types.ts") && target === "bot-module") {
      report(imp.line, `Declarative cartridge registry must not depend on bot adapter \`${resolved}\`.`);

      continue;
    }

    if (isCartridgeDeclarative && resolved.startsWith("apps/bot/src/stores/") && !imp.typeOnly) {
      report(imp.line, `Declarative cartridge module must not value-import store module \`${resolved}\`.`);

      continue;
    }

    const catalog = target === "bot-registry" && resolved !== "apps/bot/src/agent-tool-registry.ts";

    const failureType = resolved === "apps/bot/src/stores/d1.ts" && imp.kind !== "dynamic-import" && imp.names.length > 0 && imp.names.every(name => name === "D1Failed");

    const storeTypes = failureType || (
      resolved.startsWith("apps/bot/src/stores/") &&
      resolved !== "apps/bot/src/stores/d1.ts" &&
      resolved !== "apps/bot/src/stores/layers.ts" &&
      imp.kind !== "dynamic-import" &&
      !imp.names.some(name => name === "*" || /(?:Store|Layer|Statements?|Fence|S[Qq][Ll])$/u.test(name))
    );

    if (target === "bot-transport" || (mod.layer === "bot-capability" && (target === "bot-module" || catalog) && !storeTypes)) {
      report(imp.line, `Layer \`${mod.layer}\` must not depend on bot adapter \`${resolved}\`.`);
    }
  }
}

function checkValueImportCycles(
  modules: readonly AnalyzedModule[],
  moduleMap: ReadonlyMap<string, AnalyzedModule>,
  resolve: Resolve,
  violations: FenceViolation[],
): void {
  const production = modules.filter(mod => mod.isProduction);
  const prodSet = new Set(production.map(mod => mod.path));
  const adjacency = new Map<string, string[]>();

  for (const mod of production) {
    const targets = new Set<string>();

    for (const imp of mod.imports) {
      if (imp.typeOnly) continue;

      const resolved = resolve(mod.path, imp.specifier);

      if (resolved !== null && prodSet.has(resolved)) targets.add(resolved);
    }

    adjacency.set(mod.path, [...targets].sort((left, right) => left.localeCompare(right)));
  }

  let nextIndex = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const components: string[][] = [];

  const strongConnect = (node: string): void => {
    indices.set(node, nextIndex);
    lowlinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      const neighborIndex = indices.get(neighbor);

      if (neighborIndex === undefined) {
        strongConnect(neighbor);
        const currentLow = lowlinks.get(node) ?? 0;
        const neighborLow = lowlinks.get(neighbor) ?? 0;
        lowlinks.set(node, Math.min(currentLow, neighborLow));
      } else if (onStack.has(neighbor)) {
        const currentLow = lowlinks.get(node) ?? 0;
        lowlinks.set(node, Math.min(currentLow, neighborIndex));
      }
    }

    if (lowlinks.get(node) === indices.get(node)) {
      const component: string[] = [];

      for (;;) {
        const popped = stack.pop();

        if (popped === undefined) break;

        onStack.delete(popped);
        component.push(popped);

        if (popped === node) break;
      }

      if (component.length > 1) {
        component.sort((left, right) => left.localeCompare(right));
        components.push(component);
      } else if (component.length === 1) {
        const sole = component[0];

        if (sole !== undefined && (adjacency.get(sole) ?? []).includes(sole)) {
          components.push(component);
        }
      }
    }
  };

  for (const filePath of prodSet) {
    if (!indices.has(filePath)) strongConnect(filePath);
  }

  for (const component of components) {
    const memberSet = new Set(component);
    const label = component.join(" <-> ");

    for (const filePath of component) {
      const mod = moduleMap.get(filePath);
      let firstCycleLine = 1;

      if (mod !== undefined) {
        for (const imp of mod.imports) {
          if (imp.typeOnly) continue;

          const resolved = resolve(mod.path, imp.specifier);

          if (resolved !== null && memberSet.has(resolved)) {
            firstCycleLine = imp.line;
            break;
          }
        }
      }

      violations.push({
        rule: "no-value-import-cycle",
        path: filePath,
        line: firstCycleLine,
        message: `Runtime value-import cycle includes: ${label}.`,
      });
    }
  }
}

function checkExplicitBypassReasons(mod: AnalyzedModule, violations: FenceViolation[]): void {
  for (const bypass of mod.bypasses) {
    if (bypass.kind === "ts-directive") {
      if (bypass.directive === "@ts-ignore" || bypass.directive === "@ts-nocheck") {
        violations.push({
          rule: "explicit-bypass-reason",
          path: mod.path,
          line: bypass.line,
          message: `Blanket or silent TypeScript suppression \`${bypass.directive}\` is forbidden. Fix the type or use \`@ts-expect-error\` with a concrete reason.`,
        });
      } else if (!hasSubstantiveReason(bypass.reason)) {
        violations.push({
          rule: "explicit-bypass-reason",
          path: mod.path,
          line: bypass.line,
          message: `\`@ts-expect-error\` requires an explicit non-placeholder reason of at least 10 characters.`,
        });
      }

      continue;
    }

    if (bypass.scope === "block") {
      violations.push({
        rule: "explicit-bypass-reason",
        path: mod.path,
        line: bypass.line,
        message: `File-wide or block suppression \`${bypass.tool}-disable\` is forbidden. Scope suppressions to a single line with an explicit reason.`,
      });

      continue;
    }

    if (bypass.rules.length === 0) {
      violations.push({
        rule: "explicit-bypass-reason",
        path: mod.path,
        line: bypass.line,
        message: `Blanket suppression \`${bypass.tool}-disable-${bypass.scope}\` must name specific rule IDs.`,
      });

      continue;
    }

    if (!hasSubstantiveReason(bypass.reason)) {
      violations.push({
        rule: "explicit-bypass-reason",
        path: mod.path,
        line: bypass.line,
        message: `Scoped suppression for \`${bypass.rules.join(", ")}\` requires an explicit reason (\`-- <reason>\` or a comment on the immediately preceding line).`,
      });
    }
  }
}

function checkTypeEscapes(mod: AnalyzedModule, violations: FenceViolation[]): void {
  for (const escape of mod.typeEscapes) {
    violations.push({
      rule: "no-untracked-type-escape",
      path: mod.path,
      line: escape.line,
      message: escape.detail,
    });
  }
}

export function evaluateFence(
  modules: readonly AnalyzedModule[],
  options?: FenceOptions,
): FenceViolation[] {
  const sortedModules = [...modules].sort((left, right) => left.path.localeCompare(right.path));
  const moduleMap = new Map<string, AnalyzedModule>();

  for (const mod of sortedModules) {
    moduleMap.set(mod.path, mod);
  }

  const packageExports = options?.packageExports ?? new Map<string, string>();
  const resolve: Resolve = (fromPath, specifier) => resolvePackageExport(specifier, packageExports) ?? resolveInternalTarget(fromPath, specifier, moduleMap);
  const serverOnly = serverOnlyModules(sortedModules, resolve);
  const violations: FenceViolation[] = [];

  for (const mod of sortedModules) {
    checkWorkspaceBoundary(mod, resolve, violations, options?.dependencies?.get(mod.workspace));
    checkCoreDomainTransportBoundary(mod, resolve, violations);
    checkBrowserImports(mod, resolve, serverOnly, violations);
    checkBotEntrypointIsolation(mod, resolve, violations);
    checkCapabilityLayerBoundary(mod, resolve, violations);
    checkExplicitBypassReasons(mod, violations);
    checkTypeEscapes(mod, violations);
  }

  checkValueImportCycles(sortedModules, moduleMap, resolve, violations);
  violations.sort(compareViolations);

  return violations;
}
