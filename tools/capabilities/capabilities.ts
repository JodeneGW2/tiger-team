import { readFileSync } from "node:fs";
import { NodeRuntime, NodeStdio } from "@effect/platform-node";
import { Cause, Effect, Exit, Layer, Option, Schema, Stream } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { reportKind } from "@tiger/ui/data-report";
import { toTool, toToolkit } from "../../packages/capability/src/to-toolkit.ts";
import { agentToolDefinitions } from "../../apps/bot/src/agent-definitions.ts";
import { toolAccess } from "../../apps/bot/src/agent-tool-registry.ts";
import { defineContract, implement, type Contract } from "../../apps/bot/src/capabilities/contract.ts";
import { toolSummary } from "../../apps/bot/src/capabilities/discovery.ts";
import { projectReport, reportChoices } from "../../apps/bot/src/report-data.ts";

const Audience = Schema.Literals(["member", "officer"]);

const Entry = Schema.Struct({
  name: Schema.String,
  access: Schema.Literals(["read", "write"]),
  who: Schema.Literals(["member", "officer", "raid_lead", "loot_officer", "gm"]),
  where: Schema.Literals(["anywhere", "officers", "source", "dm"]),
  private: Schema.Boolean,
  confirmation: Schema.optionalKey(Schema.Literal(true)),
  handler: Schema.optionalKey(Schema.String),
  audiences: Schema.Array(Audience),
  summary: Schema.String,
});

const Detail = Schema.Struct({ ...Entry.fields, description: Schema.String, parameters: Schema.Unknown });

const memberNames = new Set(agentToolDefinitions("member").map(tool => tool.function.name));

const CATALOG: readonly (typeof Detail.Type)[] = [...agentToolDefinitions("officer")]
  .sort((left, right) => left.function.name.localeCompare(right.function.name))
  .map(({ function: definition }) => {
    const record = toolAccess(definition.name);

    if (record === undefined) throw new Error(`The tool ${definition.name} is not in the registry of the agent tools.`);

    return {
      name: definition.name,
      ...record,
      audiences: [...memberNames.has(definition.name) ? ["member" as const] : [], "officer" as const],
      summary: toolSummary(definition.description),
      description: definition.description,
      parameters: definition.parameters,
    };
  });

const PAGE = 50;

const OFFLINE_READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

const ListCapabilities = implement(defineContract({
  name: "list_capabilities",
  description: "List the bot's agent tools from the access table: read or write, who may use it, where, result privacy, the rule that stays in the handler, the toolboxes (member, officer) that hold each tool, and a one-sentence summary. Filter by audience or by words in the name or summary. Pages of up to 50. Read-only metadata; runs no bot tool.",
  input: Schema.Struct({
    audience: Schema.optionalKey(Audience),
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
    offset: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PAGE }))),
  }),
  output: Schema.Struct({ total: Schema.Int, offset: Schema.Int, tools: Schema.Array(Entry) }),
  failure: Schema.Never,
  annotations: OFFLINE_READ,
}), ({ audience, query, offset = 0, limit = PAGE }) => {
  const words = query?.toLowerCase().trim() ?? "";

  const matches = CATALOG.filter(item => (audience === undefined || item.audiences.includes(audience))
    && (words === "" || `${item.name} ${item.summary}`.toLowerCase().includes(words)));

  return Effect.succeed({ total: matches.length, offset, tools: matches.slice(offset, offset + limit) });
});

const DescribeCapability = implement(defineContract({
  name: "describe_capability",
  description: "Describe one bot agent tool: its registry access record, toolboxes, full model-facing description and JSON parameter schema. Read-only metadata; runs no bot tool.",
  input: Schema.Struct({ name: Schema.Literals(CATALOG.map(item => item.name)) }),
  output: Detail,
  failure: Schema.Never,
  annotations: OFFLINE_READ,
}), ({ name }) => Effect.fromOption(Option.fromNullishOr(CATALOG.find(item => item.name === name))).pipe(Effect.orDie));

const ProjectReport = implement(defineContract({
  name: "project_report",
  description: "Project report cards offline with the bot's own projectReport. Give synthetic ah_price or craft_cost tool result texts, newest first, and an optional kind. Returns the report (null when no result is usable) and every kind those results support. Reads and saves nothing.",
  input: Schema.Struct({
    source: Schema.Literals(["ah_price", "craft_cost"]),
    kind: Schema.optionalKey(reportKind),
    results: Schema.Array(Schema.String.check(Schema.isMaxLength(20_000))).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  }),
  output: Schema.Struct({ report: Schema.Unknown, kinds: Schema.Array(reportKind) }),
  failure: Schema.Never,
  annotations: OFFLINE_READ,
}), ({ source, kind, results }) => {
  const reads = results.map(result => ({ result }));

  return Effect.succeed({ report: projectReport(reads, source, kind), kinds: reportChoices(new Map([[source, reads]]))[0]?.kinds ?? [] });
});

type OfflineContract = Contract & { readonly annotations: typeof OFFLINE_READ };

const Capabilities = toToolkit(
  toTool(ListCapabilities.contract satisfies OfflineContract),
  toTool(DescribeCapability.contract satisfies OfflineContract),
  toTool(ProjectReport.contract satisfies OfflineContract),
);

const CapabilityHandlers = Capabilities.toLayer({
  [ListCapabilities.contract.name]: ListCapabilities.handler,
  [DescribeCapability.contract.name]: DescribeCapability.handler,
  [ProjectReport.contract.name]: ProjectReport.handler,
});

const TOOLS = Object.values(Capabilities.tools);

const MCP_DECODE = { onExcessProperty: "error", errors: "all" } as const;

const cell = (text: string): string => text.replace(/\s+/gu, " ").replaceAll("|", "\\|");

const WHO_LABELS = { member: "member", officer: "officer", raid_lead: "raid lead", loot_officer: "loot officer", gm: "GM" } as const;

const WHERE_LABELS = { anywhere: "anywhere", officers: "officers channel or DM", source: "source channel check", dm: "DM" } as const;

const PROTOCOL = [
  "## Protocol for a tool",
  "",
  "1. Design: write the real question, who asks it and where. Keep the tool open unless you can state a reason to close it.",
  "2. Build: add one row to `AGENT_TOOLS` in `apps/bot/src/agent-tool-registry.ts`. Do not add a place rule in the tool.",
  "3. Test: run the table test (`apps/bot/test/agent-tool-access.test.ts`) and one live case in the channel where the question was asked.",
  "4. Deploy: ask the live bot the original question before you say that it works.",
  "5. Watch: refusals and failed live tests must raise an alert.",
];

function reference(): string {
  const rows = CATALOG.map(item => `| \`${item.name}\` | ${item.access} | ${WHO_LABELS[item.who]} | ${WHERE_LABELS[item.where]} | ${item.private ? "yes" : "no"} | ${cell(item.handler ?? "")} |`);

  return [
    "# Bot agent tool access",
    "",
    ...PROTOCOL,
    "",
    "## Access table",
    "",
    "Generated from `AGENT_TOOLS` by `node tools/capabilities/capabilities.ts reference > docs/agent-tool-access.md`. Do not edit it by hand. A raid lead and a loot officer are officers with that duty. The GM holds every role. A member rule is open to every caller, and the tool itself checks the roster where it must. A DM counts as an officers channel for an officer. Parameters and summaries are in `describe_capability`.",
    "",
    "| Tool | Access | Who | Where | Private result | Rule in the handler |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

const callTool = Effect.fn("callTool")(function* (name: (typeof TOOLS)[number]["name"], input: string) {
  const params = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(input);
  const handlers = yield* Capabilities;
  const results = yield* Stream.runCollect(yield* handlers.handle(name, params, undefined, MCP_DECODE));

  return results.findLast(result => !result.preliminary)?.encodedResult;
});

const USAGE = `Usage: node tools/capabilities/capabilities.ts <${TOOLS.map(item => item.name).join("|")}> [json]
       node tools/capabilities/capabilities.ts reference
       node tools/capabilities/capabilities.ts mcp
A tool reads its JSON input from the argument, or from standard input when the argument is absent.
`;

const [command, argument] = process.argv.slice(2);

const tool = TOOLS.find(item => item.name === command);

if (command === "mcp") {
  const server = McpServer.layerStdio({
    name: "tiger-capabilities",
    version: "1.0.0",
    protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18],
    registrations: McpServer.toolkit(Capabilities).pipe(Layer.provide(CapabilityHandlers)),
    onStdinEnd: "interrupt",
  });

  Layer.launch(server.pipe(Layer.provide(NodeStdio.layer))).pipe(NodeRuntime.runMain);
} else if (command === "reference" && argument === undefined) {
  process.stdout.write(reference());
} else if (tool === undefined) {
  process.stderr.write(USAGE);
  process.exitCode = 2;
} else {
  const input = argument ?? (process.stdin.isTTY ? "" : readFileSync(0, "utf8"));
  const exit = await Effect.runPromiseExit(callTool(tool.name, input.trim() || "{}").pipe(Effect.provide(CapabilityHandlers)));

  if (Exit.isSuccess(exit)) process.stdout.write(`${JSON.stringify(exit.value)}\n`);
  else {
    const error = Cause.squash(exit.cause);

    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
