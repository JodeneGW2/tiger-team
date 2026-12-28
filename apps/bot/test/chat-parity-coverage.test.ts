import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { DISCORD_SUBCOMMAND_GROUP_TYPE, DISCORD_SUBCOMMAND_TYPE, DISCORD_STRING_OPTION_TYPE } from "../src/capabilities/command-types.ts";
import type { DiscordApplicationCommand, PrimitiveOption } from "../src/capabilities/command-definition.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { COMMAND_PARITY, ROLE_CHECKED_IN_TOOL, WEB_PARITY, type Covered, type Parity } from "./chat-parity-map.ts";

const SOURCE = fileURLToPath(new URL("../src/", import.meta.url));

const source = (name: string): string => readFileSync(`${SOURCE}${name}`, "utf8");

interface Leaf {
  readonly key: string;
  readonly officer: boolean;
  readonly options: readonly PrimitiveOption[];
}

function leaves(commands: readonly DiscordApplicationCommand[]): readonly Leaf[] {
  return commands.flatMap((command): Leaf[] => {
    const officer = command.name === "officer";
    const options = command.options ?? [];

    if (!options.some(option => option.type === DISCORD_SUBCOMMAND_TYPE || option.type === DISCORD_SUBCOMMAND_GROUP_TYPE)) {
      return [{ key: command.name, officer, options: options.filter((option): option is PrimitiveOption => option.type !== DISCORD_SUBCOMMAND_TYPE && option.type !== DISCORD_SUBCOMMAND_GROUP_TYPE) }];
    }

    return options.flatMap((option): Leaf[] => {
      if (option.type === DISCORD_SUBCOMMAND_GROUP_TYPE) return option.options.map(sub => ({ key: `${command.name} ${option.name} ${sub.name}`, officer, options: sub.options ?? [] }));

      return option.type === DISCORD_SUBCOMMAND_TYPE ? [{ key: `${command.name} ${option.name}`, officer, options: option.options ?? [] }] : [];
    });
  });
}

const isCovered = (entry: Parity): entry is Covered => "tools" in entry;

const toolNames = new Set(Object.keys(AGENT_TOOLS));

function assertToolsExist(label: string, entry: Parity): void {
  if (isCovered(entry)) for (const tool of entry.tools) assert.ok(toolNames.has(tool), `${label}: ${tool} is not a tool of the agent loop`);
  else assert.ok(entry.exempt.trim().length >= 20, `${label}: give a reason of at least a short sentence`);
}

const commandLeaves = leaves(COMMAND_DEFINITIONS);

const commandParity: ReadonlyMap<string, Parity> = new Map(Object.entries(COMMAND_PARITY));

test("every slash command leaf has a chat tool or an exemption, and the map names no leaf that is gone", () => {
  const missing = commandLeaves.map(leaf => leaf.key).filter(key => !commandParity.has(key));

  assert.deepEqual(missing, [], "these commands have no chat tool: add the tool, then name it in test/chat-parity-map.ts, or exempt the command with a reason");
  assert.deepEqual(Object.keys(COMMAND_PARITY).filter(key => !commandLeaves.some(leaf => leaf.key === key)), [], "the map names a command that does not exist");
  assert.ok(commandLeaves.length >= 49, "the walk found the whole menu");
});

test("each mapped command tool exists, officer commands use officer tools, and member commands use no officer tool", () => {
  for (const leaf of commandLeaves) {
    const entry = commandParity.get(leaf.key);
    assert.ok(entry !== undefined, leaf.key);
    assertToolsExist(leaf.key, entry);

    if (!isCovered(entry)) continue;

    for (const tool of entry.tools) {
      const access = AGENT_TOOLS[tool];

      if (leaf.officer) assert.ok(access.who !== "member" || ROLE_CHECKED_IN_TOOL.has(tool), `${leaf.key}: ${tool} must refuse a member in the tool API (officer true), or the tool must check the live role itself`);
      else assert.equal(access.who, "member", `${leaf.key}: a member command must not need an officer tool (${tool})`);
    }
  }
});

test("a command option with choices is a parameter, or each of its choices maps to a tool", () => {
  for (const leaf of commandLeaves) {
    const entry = commandParity.get(leaf.key);

    if (entry === undefined || !isCovered(entry)) continue;
    const choiceOptions = leaf.options.filter(option => option.type === DISCORD_STRING_OPTION_TYPE && option.choices !== undefined);
    const declared = entry.choices ?? {};

    assert.deepEqual(Object.keys(declared).sort(), choiceOptions.map(option => option.name).sort(), `${leaf.key}: name each option with choices in the map, as a parameter or with a tool for each choice`);

    for (const option of choiceOptions) {
      const mapped = declared[option.name];

      if (mapped === undefined || mapped === "parameter" || option.type !== DISCORD_STRING_OPTION_TYPE) continue;
      assert.deepEqual(Object.keys(mapped).sort(), (option.choices ?? []).map(choice => choice.value).sort(), `${leaf.key} ${option.name}: every choice needs a tool`);

      for (const [value, tool] of Object.entries(mapped)) {
        assert.ok(toolNames.has(tool), `${leaf.key} ${option.name}=${value}: ${tool} is not a tool`);
        assert.ok(entry.tools.includes(tool), `${leaf.key} ${option.name}=${value}: list ${tool} in the tools of the command`);
      }
    }
  }
});

test("every officer web page action has a chat tool or an exemption", () => {
  const prized = source("prized-web.ts");
  const actions = [...new Set([...prized.matchAll(/action === "([a-z_]+)"/gu)].map(match => `/officers/prized ${match[1]}`))];
  const signed = /function signedPage[\s\S]*?\n\}\n/u.exec(source("addon-web.ts"))?.[0] ?? "";
  const pages = [...signed.matchAll(/path === "(\/[a-z/]+)"/gu)].map(match => `${match[1]} view`);
  const confirms = [...signed.matchAll(/purpose: "(addon-[a-z]+)"/gu)].map(match => `confirm ${match[1]}`);
  const found = [...actions, "/officers/prized view", ...pages, ...confirms];

  assert.ok(actions.length >= 5 && pages.length >= 2 && confirms.length === 2, "the scan found the actions of the pages");
  assert.deepEqual(found.filter(key => !Object.hasOwn(WEB_PARITY, key)), [], "these web actions have no chat tool: add the tool, then name it in test/chat-parity-map.ts");
  assert.deepEqual(Object.keys(WEB_PARITY).filter(key => !found.includes(key)), [], "the map names a web action that does not exist");

  for (const [key, entry] of Object.entries(WEB_PARITY)) assertToolsExist(key, entry);
});
