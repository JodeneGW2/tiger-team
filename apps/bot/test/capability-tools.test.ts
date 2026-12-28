import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { suite, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { AGENT_TOOLS, toolAccess } from "../src/agent-tool-registry.ts";
import { projectReport } from "../src/report-data.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const CLI = "tools/capabilities/capabilities.ts";

const SANDBOX = ["--permission", `--allow-fs-read=${ROOT}`, "--import", "./apps/bot/test/offline-imports.ts"];

const REGISTRY_NAMES = Object.keys(AGENT_TOOLS).sort((a, b) => a.localeCompare(b));

const entry = Schema.Struct({
  name: Schema.String,
  access: Schema.Literals(["read", "write"]),
  who: Schema.Literals(["member", "officer", "raid_lead", "loot_officer", "gm"]),
  where: Schema.Literals(["anywhere", "officers", "source", "dm"]),
  private: Schema.Boolean,
  confirmation: Schema.optionalKey(Schema.Literal(true)),
  handler: Schema.optionalKey(Schema.String),
  audiences: Schema.Array(Schema.Literals(["member", "officer"])),
  summary: Schema.String,
});

const page = Schema.Struct({ total: Schema.Finite, offset: Schema.Finite, tools: Schema.Array(entry) });

const detail = Schema.Struct({ ...entry.fields, description: Schema.String.check(Schema.isMinLength(1)), parameters: looseStruct({ properties: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)), required: Schema.optional(Schema.Array(Schema.String)) }) });

const projection = Schema.Struct({ report: Schema.NullOr(looseStruct({ kind: Schema.String, source: Schema.String, title: Schema.String, rows: Schema.Array(Schema.Unknown) })), kinds: Schema.Array(Schema.String) });

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const LIMIT = 6;

let active = 0;

const queue: (() => void)[] = [];

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (active >= LIMIT) await new Promise<void>(resolve => queue.push(resolve));
  active += 1;

  try {
    return await work();
  } finally {
    active -= 1;
    queue.shift()?.();
  }
}

const cli = (args: readonly string[], stdin = ""): Promise<Run> => slot(() => spawnCli(args, stdin));

function spawnCli(args: readonly string[], stdin: string): Promise<Run> {
  const child = spawn(process.execPath, [...SANDBOX, CLI, ...args], { cwd: ROOT });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.stdin.end(stdin);

  return new Promise(resolve => child.on("close", status => resolve({ status, stdout, stderr })));
}

const jsonRuns = new Map<string, Promise<string>>();

function cliJson(tool: string, input: string): Promise<string> {
  const key = `${tool}\n${input}`;
  const known = jsonRuns.get(key);

  if (known !== undefined) return known;

  const run = cli([tool], input).then(result => {
    assert.equal(result.status, 0, result.stderr);

    return result.stdout;
  });

  jsonRuns.set(key, run);

  return run;
}

const rpcResponse = looseStruct({
  id: Schema.optional(Schema.NullOr(Schema.Finite)),
  result: Schema.optional(looseStruct({ content: Schema.optional(Schema.Array(looseStruct({ type: Schema.String, text: Schema.String }))), structuredContent: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)), isError: Schema.optional(Schema.Boolean) })),
  error: Schema.optional(looseStruct({ code: Schema.Finite, message: Schema.String })),
});

type RpcResponse = typeof rpcResponse.Type;

const toolList = looseStruct({ tools: Schema.Array(looseStruct({
  name: Schema.String,
  annotations: looseStruct({ readOnlyHint: Schema.Boolean, destructiveHint: Schema.Boolean, idempotentHint: Schema.Boolean, openWorldHint: Schema.Boolean }),
  inputSchema: looseStruct({ additionalProperties: Schema.Boolean }),
})) });

async function mcp() {
  const child = spawn(process.execPath, [...SANDBOX, CLI, "mcp"], { cwd: ROOT });
  const waiting = new Map<number | null, (response: RpcResponse) => void>();
  let next = 0;
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const exited = new Promise<never>((_, reject) => child.on("close", status => reject(new Error(`The MCP server exited with ${status}: ${stderr}`))));
  exited.catch(() => undefined);
  createInterface({ input: child.stdout }).on("line", line => {
    const response = Schema.decodeUnknownSync(rpcResponse)(JSON.parse(line));

    if (response.id === undefined) return;
    waiting.get(response.id)?.(response);
    waiting.delete(response.id);
  });

  const send = (id: number | null, line: string) => Promise.race([exited, new Promise<RpcResponse>(resolve => {
    waiting.set(id, resolve);
    child.stdin.write(`${line}\n`);
  })]);

  const request = (method: string, params = "{}") => {
    next += 1;

    return send(next, JSON.stringify({ jsonrpc: "2.0", id: next, method, params: JSON.parse(params) }));
  };

  const init = await request("initialize", JSON.stringify({ protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "capability-tools-test", version: "1" } }));
  assert.equal(init.error, undefined);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  return {
    request,
    raw: (line: string) => send(null, line),
    call: (name: string, input: string) => request("tools/call", JSON.stringify({ name, arguments: JSON.parse(input) })),
    close: () => {
      child.stdin.end();

      return exited.catch(() => undefined);
    },
  };
}

const at = (hours: number) => new Date(Date.UTC(2026, 0, 1, hours)).toISOString();

function ahResult(itemId: number, name: string, points = 0): string {
  const series = Array.from({ length: points }, (_, index) => ({ at: at(index), minPrice: 1_000 + index, medianPrice: 1_200 + index, quantity: 40 + index }));

  return JSON.stringify({
    status: "ok", itemId, name, minPrice: 1_000, medianPrice: 1_200, quantity: 40, listings: 6, syncedAt: at(points),
    history: points === 0 ? null : { window: "7d", low: 900, high: 1_400, average: 1_150, trendPercent: -3, series },
  });
}

function craftResult(reagents = 2): string {
  return JSON.stringify({
    status: "ok", recipe: "Synthetic Elixir", count: 2, reagentCost: 4_400, unpriced: [], complete: true, finished: { name: "Synthetic Elixir", total: 6_000 }, savesByCrafting: 1_600, syncedAt: at(1),
    reagents: Array.from({ length: reagents }, (_, index) => ({ item: `Reagent ${index}`, total: 2, unitPrice: 1_100, cost: 2_200, enoughForSale: true })),
  });
}

const reportInput = (source: string, results: readonly string[], kind?: string) => JSON.stringify({ source, results, kind });

const pageRuns = new Map<string, Promise<typeof entry.Type[]>>();

function allPages(audience?: "member" | "officer") {
  const known = pageRuns.get(String(audience));

  if (known !== undefined) return known;

  const run = (async () => {
    const tools: typeof entry.Type[] = [];

    for (let offset = 0; ; offset += 50) {
      const result = Schema.decodeUnknownSync(page, strictFields)(JSON.parse(await cliJson("list_capabilities", JSON.stringify({ offset, audience }))));
      tools.push(...result.tools);

      if (offset + 50 >= result.total) return tools;
    }
  })();

  pageRuns.set(String(audience), run);

  return run;
}

suite("capability tools", { concurrency: true }, () => {

test("list_capabilities pages through every registry tool with its exact access record", async () => {
  const tools = await allPages();
  assert.deepEqual(tools.map(tool => tool.name), REGISTRY_NAMES);

  for (const tool of tools) {
    const { name, audiences: _audiences, summary: _summary, ...row } = tool;

    assert.deepEqual(row, toolAccess(name), name);
  }
});

test("the member audience lists member toolbox tools and keeps officer admin tools out", async () => {
  const members = await allPages("member");
  const names = new Set(members.map(tool => tool.name));
  assert.ok(members.every(tool => tool.audiences.includes("member")));

  for (const name of ["web_search", "ah_price", "craft_cost", "my_loot", "legendary_chains", "my_legendary", "discover_capabilities"]) assert.ok(names.has(name), name);

  for (const name of ["publish_run", "channel_delete", "member_ban", "role_update", "guild_time_off", "application_stats", "manage_legendary_chain"]) assert.ok(!names.has(name), name);
  const officers = await allPages("officer");
  assert.ok(officers.some(tool => tool.name === "member_ban"));

  const legendary = officers.filter(tool => tool.name.includes("legendary"));

  assert.deepEqual(legendary.map(({ name, access, who, private: isPrivate }) => [name, access, who, isPrivate]), [
    ["legendary_chains", "read", "member", true],
    ["manage_legendary_chain", "write", "loot_officer", true],
    ["my_legendary", "write", "member", true],
  ]);

  const auction = Schema.decodeUnknownSync(page, strictFields)(JSON.parse(await cliJson("list_capabilities", JSON.stringify({ query: "Auction House" }))));
  assert.ok(auction.tools.some(tool => tool.name === "ah_price"));
  assert.ok(auction.tools.every(tool => `${tool.name} ${tool.summary}`.toLowerCase().includes("auction house")));
});

test("describe_capability returns a bounded description and JSON schema for every tool", async () => {
  const ah = Schema.decodeUnknownSync(detail, strictFields)(JSON.parse(await cliJson("describe_capability", JSON.stringify({ name: "ah_price" }))));
  assert.ok(ah.description?.startsWith(ah.summary));
  assert.ok(ah.parameters?.properties && "item" in ah.parameters.properties);
  assert.ok(ah.parameters.required?.includes("item"));

  const session = await mcp();

  try {
    for (const name of REGISTRY_NAMES) {
      const response = await session.call("describe_capability", JSON.stringify({ name }));
      const item = Schema.decodeUnknownSync(detail, strictFields)(response.result?.structuredContent);
      assert.ok(JSON.stringify(item).length < 16_000, name);
      assert.equal(item.name, name);
      const access = toolAccess(name);
      assert.ok(access, name);
      assert.deepEqual(item.audiences, access.who === "member" ? ["member", "officer"] : ["officer"], name);
    }
  } finally {
    await session.close();
  }
});

test("project_report gives the bot's own projection of synthetic auction and craft results", async () => {
  const cases = [
    { source: "ah_price", results: [ahResult(2840, "Synthetic Bar", 3)], kind: undefined, expected: "TrendChart", kinds: ["TrendChart", "DataTable", "StatGrid"] },
    { source: "ah_price", results: [ahResult(2840, "Synthetic Bar", 3)], kind: "StatGrid", expected: "StatGrid", kinds: ["TrendChart", "DataTable", "StatGrid"] },
    { source: "ah_price", results: [ahResult(2840, "Synthetic Bar"), ahResult(2841, "Synthetic Ore")], kind: undefined, expected: "ComparisonTable", kinds: ["ComparisonTable", "DataTable"] },
    { source: "craft_cost", results: [craftResult()], kind: undefined, expected: "Breakdown", kinds: ["Breakdown", "Leaderboard", "DataTable", "StatGrid", "ComparisonTable"] },
    { source: "craft_cost", results: [craftResult()], kind: "ComparisonTable", expected: "ComparisonTable", kinds: ["Breakdown", "Leaderboard", "DataTable", "StatGrid", "ComparisonTable"] },
    { source: "craft_cost", results: [craftResult()], kind: "ProgressBar", expected: "Breakdown", kinds: ["Breakdown", "Leaderboard", "DataTable", "StatGrid", "ComparisonTable"] },
    { source: "craft_cost", results: [JSON.stringify({ ...JSON.parse(craftResult()), finishedQuantity: null, finished: null, savesByCrafting: null })], kind: "ComparisonTable", expected: "Breakdown", kinds: ["Breakdown", "Leaderboard", "DataTable", "StatGrid"] },
  ] as const;

  await Promise.all(cases.map(async item => {
    const result = Schema.decodeUnknownSync(projection, strictFields)(JSON.parse(await cliJson("project_report", reportInput(item.source, item.results, item.kind))));
    assert.equal(result.report?.kind, item.expected, `${item.source} ${item.kind}`);
    assert.equal(result.report?.source, item.source);
    assert.deepEqual(result.kinds, item.kinds);
    assert.deepEqual(result.report, projectReport(item.results.map(text => ({ result: text })), item.source, item.kind));
  }));

  await Promise.all(["not json", JSON.stringify({ status: "error", message: "No such item." }), JSON.stringify({ status: "ok" })].map(async unusable => {
    const result = Schema.decodeUnknownSync(projection, strictFields)(JSON.parse(await cliJson("project_report", reportInput("craft_cost", [unusable]))));
    assert.deepEqual(result, { report: null, kinds: [] }, unusable);
  }));
});

const CALLS = [
  ["list_capabilities", "{}"],
  ["list_capabilities", JSON.stringify({ audience: "member", offset: 50, limit: 20 })],
  ["describe_capability", JSON.stringify({ name: "craft_cost" })],
  ["project_report", reportInput("ah_price", [ahResult(2840, "Synthetic Bar", 4)])],
  ["project_report", reportInput("craft_cost", [craftResult()], "ComparisonTable")],
] as const;

test("the stdio MCP server lists strict read-only tools with their contract hints and returns the same JSON as the CLI", async () => {
  const session = await mcp();

  try {
    const listed = Schema.decodeUnknownSync(toolList)((await session.request("tools/list")).result);
    assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ["describe_capability", "list_capabilities", "project_report"]);

    for (const tool of listed.tools) {
      assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, tool.name);
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    }

    await Promise.all(CALLS.map(async ([name, input]) => {
      const response = await session.call(name, input);
      const expected = JSON.parse(await cliJson(name, input));
      assert.equal(response.result?.isError, false, `${name} ${input}`);
      assert.deepEqual(response.result?.structuredContent, expected, `${name} ${input}`);
      assert.deepEqual(JSON.parse(response.result?.content?.[0]?.text ?? "null"), expected, `${name} ${input}`);
    }));
  } finally {
    await session.close();
  }
});

const MALFORMED = [
  ["list_capabilities", JSON.stringify({ limt: 5 })],
  ["list_capabilities", JSON.stringify({ limit: 51 })],
  ["list_capabilities", JSON.stringify({ offset: -1 })],
  ["list_capabilities", JSON.stringify({ audience: "gm" })],
  ["list_capabilities", JSON.stringify({ query: "x".repeat(81) })],
  ["describe_capability", JSON.stringify({ name: "not_a_tool" })],
  ["describe_capability", "{}"],
  ["project_report", reportInput("raid_log_summary", [craftResult()])],
  ["project_report", reportInput("craft_cost", [])],
  ["project_report", reportInput("craft_cost", Array.from({ length: 11 }, () => craftResult()))],
  ["project_report", reportInput("craft_cost", ["x".repeat(20_001)])],
  ["project_report", reportInput("craft_cost", [craftResult()], "PieChart")],
  ["project_report", JSON.stringify({ source: "craft_cost", results: [{ status: "ok" }] })],
] as const;

test("malformed input is refused by the CLI and the MCP server alike, and the server keeps serving", async () => {
  await Promise.all(MALFORMED.map(async ([name, input]) => {
    const run = await cli([name], input);
    assert.equal(run.status, 2, `${name} ${input.slice(0, 80)}`);
    assert.equal(run.stdout, "");
  }));

  await Promise.all([["list_capabilities", "{not json"], ["run_bot_tool"], ["reference", "extra"], []].map(async args => {
    const run = await cli(args);
    assert.equal(run.status, 2, args.join(" "));
    assert.equal(run.stdout, "");
  }));

  const session = await mcp();

  try {
    await Promise.all(MALFORMED.map(async ([name, input]) => {
      const response = await session.call(name, input);
      assert.ok(response.error !== undefined || response.result?.isError === true, `${name} ${input.slice(0, 80)}`);
    }));

    assert.equal((await session.raw("{not json")).error?.code, -32_700);
    assert.ok((await session.call("run_bot_tool", "{}")).error);
    const after = await session.call("list_capabilities", JSON.stringify({ limit: 1 }));
    assert.equal(Schema.decodeUnknownSync(page, strictFields)(after.result?.structuredContent).tools.length, 1);
  } finally {
    await session.close();
  }
});

test("responses stay bounded for the largest page and the largest reports", async () => {
  const largestPage = await cliJson("list_capabilities", JSON.stringify({ limit: 50 }));
  assert.equal(Schema.decodeUnknownSync(page, strictFields)(JSON.parse(largestPage)).tools.length, 50);
  assert.ok(largestPage.length < 32_000, String(largestPage.length));

  const trends = Array.from({ length: 10 }, (_, index) => ahResult(3_000 + index, `Synthetic item ${"x".repeat(120)}`, 100));
  const report = await cliJson("project_report", reportInput("ah_price", trends, "TrendChart"));
  assert.equal(Schema.decodeUnknownSync(projection, strictFields)(JSON.parse(report)).report?.rows.length, 100);
  assert.ok(report.length < 64_000, String(report.length));

  const craft = await cliJson("project_report", reportInput("craft_cost", [craftResult(100)]));
  assert.equal(Schema.decodeUnknownSync(projection, strictFields)(JSON.parse(craft)).report?.rows.length, 100);
  assert.ok(craft.length < 64_000, String(craft.length));
});

test("the Markdown reference has one row per registry tool from the same metadata as the list", async () => {
  const run = await cli(["reference"]);
  assert.equal(run.status, 0, run.stderr);
  const rows = run.stdout.split("\n").filter(line => line.startsWith("| `"));
  const tools = await allPages();
  assert.equal(rows.length, tools.length);

  const who = { member: "member", officer: "officer", raid_lead: "raid lead", loot_officer: "loot officer", gm: "GM" };
  const where = { anywhere: "anywhere", officers: "officers channel or DM", source: "source channel check", dm: "DM" };

  for (const [index, tool] of tools.entries()) {
    const cells = rows[index]?.split(/(?<!\\)\|/u).map(cell => cell.trim());
    assert.deepEqual(cells?.slice(1, 6), [`\`${tool.name}\``, tool.access, who[tool.who], where[tool.where], tool.private ? "yes" : "no"], tool.name);
  }

  assert.equal(readFileSync(new URL("../../../docs/agent-tool-access.md", import.meta.url), "utf8"), run.stdout, "run: node tools/capabilities/capabilities.ts reference > docs/agent-tool-access.md");
});

test("the sandbox refuses a file write, so a passing run proves the tools wrote nothing", async () => {
  const child = spawn(process.execPath, [...SANDBOX, "--input-type=module", "-e", "import { writeFileSync } from 'node:fs'; writeFileSync('capability-tools-probe.txt', 'x');"], { cwd: ROOT });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const status = await new Promise<number | null>(resolve => child.on("close", resolve));
  assert.notEqual(status, 0);
  assert.match(stderr, /ERR_ACCESS_DENIED/u);
});
});
