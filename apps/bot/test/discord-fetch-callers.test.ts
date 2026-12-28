import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const BOT = fileURLToPath(new URL("../", import.meta.url));

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly option: string;
}

function declaredObject(node: ts.Node, name: string): ts.ObjectLiteralExpression | undefined {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer !== undefined && ts.isObjectLiteralExpression(node.initializer)) {
    return node.initializer;
  }

  return ts.forEachChild(node, child => declaredObject(child, name));
}

function initOf(call: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
  const init = call.arguments[2];

  if (init === undefined || ts.isObjectLiteralExpression(init)) return init;

  if (!ts.isIdentifier(init)) return undefined;
  let scope: ts.Node = call;

  while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;

  return declaredObject(scope, init.text);
}

function legacyOption(property: ts.ObjectLiteralElementLike): string | null {
  const name = property.name !== undefined && ts.isIdentifier(property.name) ? property.name.text : null;

  if (name === "redirect") return "redirect";

  if (name !== "signal" || !ts.isPropertyAssignment(property)) return null;
  const value = property.initializer;

  return ts.isCallExpression(value) && value.expression.getText() === "AbortSignal.timeout" ? "signal: AbortSignal.timeout" : null;
}

function findLegacyOptions(file: string, text: string): Finding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Finding[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "discordFetchWithRetry") {
      for (const property of initOf(node)?.properties ?? []) {
        const option = legacyOption(property);

        if (option !== null) found.push({ file, line: source.getLineAndCharacterOfPosition(property.getStart()).line + 1, option });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(source);

  return found;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(join(BOT, directory), { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".ts"))
    .map(name => join(directory, name));
}

test("the fence finds old options inline, in an init built in the same function, and keeps deliberate signals", () => {
  const inline = findLegacyOptions("a.ts", `discordFetchWithRetry(t, u, { method, redirect: "manual", signal: AbortSignal.timeout(10_000) });`);
  assert.deepEqual(inline.map(item => item.option), ["redirect", "signal: AbortSignal.timeout"]);

  const named = findLegacyOptions("b.ts", `async function f() {\n  const init: RequestInit = { method, signal: AbortSignal.timeout(TIMEOUT) };\n  return discordFetchWithRetry(t, u, init);\n}`);
  assert.deepEqual(named.map(item => [item.line, item.option]), [[2, "signal: AbortSignal.timeout"]]);

  const kept = findLegacyOptions("c.ts", `discordFetchWithRetry(t, u, { method, signal: stop.signal }, { deadline });\nfetch(u, { redirect: "manual", signal: AbortSignal.timeout(5_000) });`);
  assert.deepEqual(kept, []);
});

test("bot code and scripts leave the redirect and the per-attempt timeout of a Discord request to the core transport", () => {
  const findings = [...sourceFiles("src"), ...sourceFiles("scripts")]
    .flatMap(file => {
      const text = readFileSync(join(BOT, file), "utf8");

      return text.includes("discordFetchWithRetry") ? findLegacyOptions(file, text) : [];
    });

  assert.deepEqual(findings, [], "remove these options: the core transport owns them, and `deadline` is the whole-call limit");
});
