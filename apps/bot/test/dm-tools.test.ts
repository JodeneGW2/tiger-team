import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { fixtureId } from "../corpus/world.ts";
import { toolbox } from "../src/agent-tools.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { quietStack } from "./quiet-stack.ts";
import { Stack } from "./agent-live/stack.ts";
import { run } from "./run-effect.ts";
import { rolesOf, type ToolWho } from "../src/agent-tool-registry.ts";

const MEMBER = fixtureId("member.m10");

const OFFICER = fixtureId("member.m02");

const OUTSIDER = "400000000000000099";

const DM_CHANNEL = "700000000000000201";

const THEIRS = "https://www.warcraftlogs.com/reports/AbCd1234";

const reply = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

async function dmTools(stack: Stack, requester: string, parts: { readonly holds: ReadonlySet<ToolWho>; readonly dm: boolean }) {
  const row = { message_id: "700000000000000202", channel_id: DM_CHANNEL, requester_id: requester, request_text: "x", created_at: stack.now, reference_id: null };
  const transport = withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit());

  return run(stack.env, toolbox(stack.env, transport, row, { ...parts, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" }));
}

async function ask(stack: Stack, tools: Awaited<ReturnType<typeof dmTools>>, name: string, args: Readonly<Record<string, string>>) {
  const tool = tools.find(item => item.definition.function.name === name);
  assert.ok(tool, `the toolbox has ${name}`);

  return reply(JSON.parse(await run(stack.env, tool.run(JSON.stringify(args), { id: `call-${name}` }))));
}

test("a member in a DM with the bot reads the confirmed plans and the log tools, and the same ones outside a DM", async t => {
  const stack = quietStack();
  t.after(() => stack.close());

  const inDm = await dmTools(stack, MEMBER, { holds: rolesOf("member"), dm: true });
  assert.equal((await ask(stack, inDm, "confirmed_strategy", {}))["status"], "none");
  assert.ok("status" in await ask(stack, inDm, "compare_report", { theirs: THEIRS }), "compare_report reaches its read in a DM; warcraftlogs-compare.test.ts checks both pulls");

  const outside = await dmTools(stack, MEMBER, { holds: rolesOf("member"), dm: false });
  assert.equal((await ask(stack, outside, "confirmed_strategy", {}))["status"], "none");
  assert.ok("status" in await ask(stack, outside, "compare_report", { theirs: THEIRS }), "compare_report reaches its read in any chat");
});

test("an officer in a DM with the bot reads the confirmed plans, compares a report and reads the live pull setting", async t => {
  const stack = quietStack();
  t.after(() => stack.close());
  Object.assign(stack.env, { WCL_CLIENT_ID: "synthetic-client-id", WCL_CLIENT_SECRET: "synthetic-client-secret", WCL_GUILD_ID: "12345" });

  const inDm = await dmTools(stack, OFFICER, { holds: rolesOf("officer"), dm: true });
  assert.equal((await ask(stack, inDm, "confirmed_strategy", {}))["status"], "none");
  assert.ok("status" in await ask(stack, inDm, "compare_report", { theirs: THEIRS }), "compare_report reaches its read in a DM; warcraftlogs-compare.test.ts checks both pulls");
  assert.ok("enabled" in await ask(stack, inDm, "live_pull_analysis", {}), "an officer reads the live pull setting in a DM");

  const outside = await dmTools(stack, OFFICER, { holds: rolesOf("officer"), dm: false });
  assert.equal((await ask(stack, outside, "confirmed_strategy", {}))["status"], "none");
});

test("in a DM a member has no officer tool and a non-member is refused", async t => {
  const stack = quietStack();
  t.after(() => stack.close());

  const member = await dmTools(stack, MEMBER, { holds: rolesOf("member"), dm: true });
  const names = member.map(tool => tool.definition.function.name);

  for (const name of ["link_raid_log", "live_pull_analysis", "read_strategy_post", "draft_boss_strategy", "post_to_channel", "send_dm_to_members"]) assert.ok(!names.includes(name), `a member has no ${name} in a DM`);

  const outsider = await dmTools(stack, OUTSIDER, { holds: rolesOf("member"), dm: true });

  for (const [name, args] of [["confirmed_strategy", {}], ["compare_report", { theirs: THEIRS }], ["wcl_search", { action: "guild", boss: "archi" }]] as const) {
    assert.match(String((await ask(stack, outsider, name, args))["error"]), /Only guild members/u, `${name} for a non-member in a DM`);
  }
});
