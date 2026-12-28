import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { pollTools } from "../src/agent-poll.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { resolveChannelAudience } from "../src/channel-posts.ts";
import { guardDiscordFetch } from "../src/discord-guard.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { linkRaidReport } from "../src/warcraftlogs-officer.ts";
import { runExit } from "./run-effect.ts";
import { CODE, ENV_SECRETS, NOW, RAID, fixture } from "./warcraftlogs-fixture.ts";

const plain = withDiscordGlobalLimit(async () => new Response("{}"), createDiscordGlobalLimit());

const lost = guardDiscordFetch(plain, () => Effect.fail(new D1Failed({ operation: "test.guard", cause: new LeaseLost("The run is closed.") })));

const env = {
  DISCORD_BOT_TOKEN: "token",
  DISCORD_APPLICATION_ID: "920000000000000001",
  DISCORD_GUILD_ID: "600000000000000001",
  DISCORD_RANK_ROLE_IDS: "{}",
  DISCORD_DUTY_ROLE_IDS: "{}",
  DISCORD_GM_ROLE_ID: "600000000000000009",
};

const assertLeaseStop = <A>(exit: Exit.Exit<A, unknown>) => {
  assert.ok(Exit.isFailure(exit));
  assert.ok(Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause), `the lease stop stays in the failure channel: ${Cause.pretty(exit.cause).slice(0, 300)}`);
  const error = Cause.squash(exit.cause);
  assert.ok(error instanceof LeaseLost || (error instanceof D1Failed && error.cause instanceof LeaseLost));
};

test("a channel audience read that loses the run lease is a typed lease stop", async () => {
  const { d1 } = openMigratedDatabase();

  assertLeaseStop(await runExit(d1, resolveChannelAudience(env, lost, "500000000000000001")));
});

test("a poll tool that loses the run lease is a typed lease stop", async () => {
  const { d1 } = openMigratedDatabase();
  const [tool] = pollTools(env, lost, { requestId: "70000000000000001", requester: "400000000000000001", channelId: "500000000000000001", dm: false, audience: undefined, ledger: new PrivacyLedger() });
  assert.ok(tool !== undefined);

  assertLeaseStop(await runExit(d1, tool.run('{"question":"Which night?","answers":["Wednesday","Thursday"]}', { id: "call" })));
});

test("linking a Warcraft Logs report after the run lease is lost is a typed lease stop", async () => {
  const { db: d1 } = fixture();

  const raid = {
    id: RAID.id, starts_at: RAID.starts_at, ends_at: RAID.ends_at, instance: RAID.instance, title: "", size: 20, is_optional: 0, status: "done",
    discord_msg: null, discord_thread: null, roster_discord_message: null, cancel_reason: null, cancelled_by: null, cancelled_at: null,
  } as const;

  assertLeaseStop(await runExit(d1, linkRaidReport({ env: ENV_SECRETS, transport: lost, actor: "400000000000000001", raid, report: CODE, confirm: true, now: NOW })));
});
