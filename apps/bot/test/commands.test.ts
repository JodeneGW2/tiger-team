import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { SETTABLE_RANKS } from "../src/stores/rank-policy.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { DISCORD_INTEGER_OPTION_TYPE, DISCORD_STRING_OPTION_TYPE } from "../src/capabilities/command-types.ts";
import type { DiscordApplicationCommand } from "../src/capabilities/command-definition.ts";
import { commandDispatcher, commandEnvelopeSchema } from "../src/command-dispatch.ts";

const COMMANDS: readonly DiscordApplicationCommand[] = COMMAND_DEFINITIONS;

test("every command name is unique", () => {
  const names = COMMANDS.map(command => command.name);
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index);

  assert.deepEqual(duplicates, [], `duplicate command names: ${duplicates.join(", ")}`);
});

test("every subcommand name is unique inside its command", () => {
  for (const command of COMMANDS) {
    const names = (command.options ?? []).map(option => option.name);
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index);

    assert.deepEqual(duplicates, [], `${command.name} repeats: ${duplicates.join(", ")}`);
  }
});

interface Branch {
  readonly name: string;
  readonly options?: readonly { readonly type: number; readonly name: string }[] | undefined;
}

const branchSchema = looseStruct({ name: Schema.String, options: Schema.optional(Schema.Array(looseStruct({ type: Schema.Finite, name: Schema.String }))) });

const decodeBranchOption = Schema.decodeUnknownOption(branchSchema);

const decodeRankOptions = Schema.decodeUnknownSync(Schema.Struct({ options: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.Finite, choices: Schema.optional(Schema.Array(Schema.Struct({ value: Schema.String }))) })) }));

const decodeOptionContainer = Schema.decodeUnknownSync(Schema.Struct({
  options: Schema.Array(Schema.Struct({
    name: Schema.String,
    type: Schema.Finite,
    required: Schema.optional(Schema.Boolean),
    min_value: Schema.optional(Schema.Finite),
    autocomplete: Schema.optional(Schema.Boolean),
    choices: Schema.optional(Schema.Array(Schema.Struct({ value: Schema.String }))),
  })),
}));

const decodeNestedOptions = Schema.decodeUnknownSync(Schema.Array(looseStruct({ type: Schema.Finite, name: Schema.String })));

const decodeLeafOption = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, autocomplete: Schema.optional(Schema.Boolean) }));

const decodeCommandOption = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, description: Schema.String, options: Schema.optional(Schema.Array(Schema.Unknown)), choices: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String }))) }));

const decodeCommandEnvelope = Schema.decodeUnknownSync(commandEnvelopeSchema);

const decodeCommandEnvelopeOption = Schema.decodeUnknownOption(commandEnvelopeSchema);

function branchAt(path: readonly string[]): Branch | undefined {
  let branch: Branch | undefined = COMMANDS.find(command => command.name === path[0]);

  for (const part of path.slice(1)) {
    branch = Option.getOrUndefined(decodeBranchOption(branch?.options?.find(option => option.name === part)));
  }

  return branch;
}

function childNames(path: readonly string[]): readonly string[] {
  return (branchAt(path)?.options ?? []).map(option => option.name);
}

test("officer rank offers exactly the ranks the data layer accepts", () => {
  const rank = branchAt(["officer", "members", "rank"]);

  assert.ok(rank, "officer members has a rank subcommand");

  const rankOption = decodeRankOptions(rank).options.find(option => option.name === "rank");

  assert.ok(rankOption && rankOption.type === DISCORD_STRING_OPTION_TYPE, "rank is a string option");

  const choices: readonly string[] = (rankOption.choices ?? []).map(choice => choice.value);
  const settable: readonly string[] = SETTABLE_RANKS;

  assert.deepEqual(choices, settable, "a choice the data layer refuses would be a dead option");
  assert.ok(!choices.includes("gm"), "transferring GM stays deliberate and out of band");
});

test("the menu has eight commands; only /officer is hidden", () => {
  const hidden = COMMANDS.filter(command => "default_member_permissions" in command);

  assert.deepEqual(hidden.map(command => command.name), ["officer"]);
  assert.deepEqual(COMMANDS.map(command => command.name), ["raid", "away", "me", "loot", "craft", "ah", "events", "officer"]);
  assert.deepEqual(childNames(["craft"]), ["order"]);
  assert.deepEqual(childNames(["events"]), ["create", "browse"]);
  assert.equal(COMMANDS.some(command => command.name === "activity"), false);
});

test("every action sits in the approved eight-command layout", () => {
  assert.deepEqual(childNames(["raid"]), ["signup", "withdraw", "schedule", "roster", "plan", "ready", "log"]);
  assert.deepEqual(childNames(["me"]), ["legendary", "profile", "character", "professions", "settings"]);
  assert.deepEqual(childNames(["me", "character"]), ["set", "main", "remove"]);
  assert.deepEqual(childNames(["me", "settings"]), ["timezone", "surveys"]);
  assert.deepEqual(childNames(["loot"]), ["legendary", "me", "item", "why", "standings", "history", "incidents", "prized", "bis", "guide"], "the gear plan commands are retired: claims are made in the raid");
  assert.deepEqual(childNames(["officer"]), ["agent-usage", "raid", "loot", "events", "members", "professions", "server", "addon"]);
  assert.deepEqual(childNames(["officer", "raid"]), ["create", "cancel", "roster", "check", "plan", "attendance", "assign", "seats", "log", "bench"]);
  assert.deepEqual(childNames(["officer", "loot"]), ["legendary", "record", "prized", "season", "incident", "resolve", "incidents"]);
  assert.deepEqual(childNames(["officer", "events"]), ["create", "launcher"]);
  assert.deepEqual(childNames(["officer", "members"]), ["rank", "crew", "trial", "funnel", "survey", "bounty-board"]);
  assert.deepEqual(childNames(["officer", "professions"]), ["report", "preview", "post"]);
  assert.deepEqual(childNames(["officer", "server"]), ["access", "role-create"]);
  assert.deepEqual(childNames(["officer", "addon"]), ["link", "unlink", "held"]);
});

test("Legendary commands register integer raid autocomplete and drop legacy prized assignment options", () => {
  for (const path of [["loot", "legendary"], ["officer", "loot", "legendary"]] as const) {
    const raid = decodeOptionContainer(branchAt(path)).options.find(option => option.name === "raid");
    assert.deepEqual(raid, { type: DISCORD_INTEGER_OPTION_TYPE, name: "raid", min_value: 1, autocomplete: true }, path.join(" "));
  }

  const officerPrized = decodeOptionContainer(branchAt(["officer", "loot", "prized"])).options;
  const listChoices = officerPrized.find(option => option.name === "list")?.choices?.map(choice => choice.value);
  assert.deepEqual(listChoices, ["add", "remove", "season"]);
  assert.equal(officerPrized.some(option => option.name === "member" || option.name === "crew"), false);
});

test("member commands work in any channel and in a DM; events and officer stay in the server", () => {
  for (const command of COMMANDS) {
    const contexts: readonly number[] = command.contexts;

    assert.deepEqual(contexts, ["events", "officer"].includes(command.name) ? [0] : [0, 1], command.name);
  }
});

test("each command fits Discord's 8000 character limit", () => {
  for (const command of COMMANDS) {
    const text = [...JSON.stringify(command).matchAll(/"(?:name|description|value)":"((?:[^"\\]|\\.)*)"/gu)].map(match => match[1] ?? "").join("");

    assert.ok(text.length <= 8_000, `${command.name} is ${text.length} characters`);
  }
});

test("raid, boss, and character options offer suggestions instead of IDs", () => {
  const leaves: { readonly name: string; readonly autocomplete?: boolean | undefined }[] = [];

  function walk(options: readonly { readonly type: number; readonly name: string; readonly options?: readonly unknown[] }[]): void {
    for (const option of options) {
      if (option.type === 1 || option.type === 2) walk(decodeNestedOptions(option.options ?? []));
      else leaves.push(decodeLeafOption(option));
    }
  }

  for (const command of COMMANDS) walk(command.options ?? []);

  const matching = leaves.filter(option => ["raid", "boss", "character", "item", "timezone"].includes(option.name));

  assert.deepEqual([...new Set(matching.map(option => option.name))].sort(), ["boss", "character", "item", "raid", "timezone"]);

  for (const leaf of matching) {
    assert.equal(leaf.autocomplete, true, `${leaf.name} should suggest choices`);
  }
});

test("Discord's limits on names and descriptions are respected at every level of each command", () => {
  function check(path: string, options: readonly unknown[]): void {
    for (const raw of options) {
      const option = decodeCommandOption(raw);
      const at = `${path}.${option.name}`;

      assert.match(option.name, /^[a-z0-9_-]{1,32}$/u, at);
      assert.ok(option.description.length >= 1 && option.description.length <= 100, `${at} description has ${option.description.length} characters`);

      for (const choice of option.choices ?? []) assert.ok(choice.name.length <= 100, `${at} choice ${choice.name}`);
      check(at, option.options ?? []);
    }
  }

  for (const command of COMMANDS) {
    assert.match(command.name, /^[a-z-]{1,32}$/u, command.name);
    assert.ok(command.description.length <= 100, `${command.name} description too long`);
    check(command.name, command.options ?? []);
  }
});

test("command dispatch refuses unknown paths and invalid options and keeps handler errors", async () => {
  const fault = new Error("command failed");
  const request = { now: "2026-12-01T00:00:00Z" };
  let calls = 0;

  const dispatch = commandDispatcher<typeof request>(async (command, context) => {
    calls++;
    assert.equal(context, request);
    assert.deepEqual(command.path, ["away"]);
    throw fault;
  });

  const envelope = decodeCommandEnvelope({
    id: "100000000000000001", type: 2, application_id: "200000000000000001", token: "test-token",
    user: { id: "300000000000000001" }, data: { name: "away" },
  });

  assert.equal(await dispatch({ ...envelope, data: { name: "unknown" } }, request), null);
  assert.equal(await dispatch({ ...envelope, data: { name: "away", options: [{ type: 4, name: "when", value: 2 }] } }, request), null);
  assert.equal(await dispatch({ ...envelope, data: { name: "me", options: [{ type: 1, name: "settings", options: [{ type: 3, name: "memory", value: "off" }] }] } }, request), null);
  assert.equal(await dispatch({ ...envelope, data: { name: "me", options: [{ type: 1, name: "settings", options: [{ type: 3, name: "forget", value: "all" }] }] } }, request), null);
  assert.equal(calls, 0);
  await assert.rejects(dispatch(envelope, request), error => error === fault);
  assert.equal(calls, 1);
});

test("command text accepts Discord's 6000 character option limit", () => {
  const envelope = {
    id: "100000000000000001", type: 2, application_id: "200000000000000001", token: "test-token",
    data: { name: "raid", options: [{ type: 1, name: "note", options: [{ type: 3, name: "text", value: "x".repeat(6_000) }] }] },
  };

  assert.equal(Option.isSome(decodeCommandEnvelopeOption(envelope)), true);
  assert.equal(Option.isSome(decodeCommandEnvelopeOption({ ...envelope, data: { ...envelope.data, options: [{ type: 1, name: "note", options: [{ type: 3, name: "text", value: "x".repeat(6_001) }] }] } })), false);
});

test("the review modal explains the score format it accepts", async () => {
  const { parseHumanScores, reviewModalFields } = await import("../src/application-jobs.ts");
  const scores = reviewModalFields.find(field => field.id === "scores");

  assert.ok(scores, "the review modal asks for scores");
  assert.ok(scores.placeholder !== undefined, "a field with a strict format needs an example");
  assert.ok(scores.placeholder.length <= 100, "Discord truncates a placeholder past 100 characters");

  const example = scores.placeholder.slice(scores.placeholder.lastIndexOf(":") + 1).trim();

  assert.notEqual(parseHumanScores(example), null, `the placeholder shows "${example}", which must parse`);
  assert.deepEqual(parseHumanScores("3 2.5 3 1 2.75"), { role: 3, judgment: 2.5, reliability: 3, conduct: 1, fit: 2.75 }, "decimals keep their value");

  for (const written of ["3 2 3 1 2", "3,2,3,1,2", "3, 2, 3, 1, 2", "3/2/3/1/2", "3-2-3-1-2", "32312", "3 2.5 3 1 2", "2.75, 2.75, 2.75, 2.75, 2.75", "3.0 1.25 2 2 1"]) {
    assert.notEqual(parseHumanScores(written), null, `${written} should parse`);
    assert.ok(written.length <= scores.maximum, `${written} must fit max_length ${scores.maximum}`);
  }

  for (const wrong of ["3 2 3 1", "4 2 3 1 2", "3231", "323121", "0 2 3 1 2", "great", "3.5 2 3 1 2", "2.555 2 3 1 2", "0.5 2 3 1 2", "2,5 3 3 1 2"]) {
    assert.equal(parseHumanScores(wrong), null, `${wrong} is not five scores from 1 to 3`);
  }
});
