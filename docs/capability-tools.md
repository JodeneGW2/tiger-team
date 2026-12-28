# Capability tools

`tools/capabilities/capabilities.ts` is a local tool for agents and developers. It shows the metadata of the bot's agent
tools and projects report cards from synthetic data. Each tool is one contract and one handler from
`apps/bot/src/capabilities/contract.ts`. The CLI and the stdio MCP server call the Effect toolkit that `toTool` makes from
those contracts, so the same JSON input gives the same JSON result.

## Use it

Run each command from the repository root in `nix develop`. A tool reads its JSON input from the argument, or from standard
input when the argument is absent.

```sh
node tools/capabilities/capabilities.ts list_capabilities '{"audience":"member","query":"loot"}'
node tools/capabilities/capabilities.ts describe_capability '{"name":"ah_price"}'
node tools/capabilities/capabilities.ts project_report < synthetic-report.json
node tools/capabilities/capabilities.ts reference
node --permission --allow-fs-read="$PWD" tools/capabilities/capabilities.ts mcp
```

| Tool | Input | Result |
| --- | --- | --- |
| `list_capabilities` | `audience`, `query`, `offset`, `limit` (up to 50) | One page of registry tools: access, who, where, private result, the rule in the handler, toolboxes and summary. |
| `describe_capability` | `name` of a registry tool | The same fields, the full description and the JSON parameter schema. |
| `project_report` | `source` (`ah_price` or `craft_cost`), `results` (tool result texts, newest first), optional `kind` | The `projectReport` card, or null, and every kind that those results support. |

`reference` prints [the tool access page](agent-tool-access.md) from the access table. CI fails when that page is not
current. `mcp` serves the tools over standard input and output.
Refused input exits with code 2, writes the reason to standard error and writes nothing to standard output. The MCP
server answers it with an error and keeps serving.

## Rules the code must keep

- Add or change a tool only through its `defineContract` and `implement` pair. The contract holds the name, description,
  input, output and annotations. Do not write a second schema, tool definition or handler for one surface. The contracts
  must declare read-only, non-destructive, idempotent and closed-world operation. The MCP server gets all four hints
  from these declarations. Bot access rules stay in the agent registry.
- The CLI and MCP server read descriptions and parameters from the bot contracts. They must not load the bot,
  start a provider, read a credential or saved result, or use the network.
- Generate model parameters from the input validator. If chat accepts extra fields or supplies a missing value,
  use the input form of the schema. Keep the limits in the validator and test both the model and chat behavior.
- Each registered tool must have one definition. The access table supplies `who`, `where` and `private`. The `audiences` field
  lists the chat catalogs that include the tool. Tests compare these definitions with the member and officer catalogs.
- Give `project_report` synthetic results only. Never paste a saved tool result, a member name or text from Discord.
- The CLI and MCP server use strict inputs. An unknown key, a value out of range or an unsupported report source is
  refused. Chat tools keep their documented defaults for older callers. Page sizes, result counts, character limits, and
  row caps are enforced by the contract input validators in `tools/capabilities/capabilities.ts` and `projectReport` in
  `apps/bot/src/report-data.ts`.
- Start the MCP server with Node's permission model as shown above. It then cannot write a file or start a process.
  Add it to an MCP client only through that client's own setup.

The checks are in [verify/capability-tools.verify.json](../verify/capability-tools.verify.json).
