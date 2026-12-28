import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { routeChatModel } from "../src/agent-route.ts";
import { parseAwayText } from "../src/away-parser.ts";
import type { CommandInput } from "../src/command-context.ts";
import { routeCommand } from "../src/command-routes.ts";
import { runCommandSync } from "../src/command-sync.ts";
import { crewCommand } from "../src/crew.ts";
import { handleRequest, type Env } from "../src/index.ts";
import { runProfileSettings } from "../src/profile-settings-action.ts";
import { rosterReminderCurrent } from "../src/roster-reminders.ts";
import { handleSeatsCommand } from "../src/seats-command.ts";
import { run } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

const NOW = "2026-09-02T12:00:00.000Z";

const SECRET = "0".repeat(32);

function makeEnv(d1: D1Database, publicKey: string): Env {
  return {
    ...workerEnv(d1),
    DISCORD_PUBLIC_KEY: publicKey,
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000007",
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    AI: { async run() { return { response: {} }; } },
  };
}

function cmd(name: string, path: readonly [string, ...string[]], values: ReadonlyMap<string, string | number | boolean> = new Map()): CommandInput {
  return { id: "1", name, path, values, actorId: "u1", channelId: "ch1", guildId: "200000000000000001", token: "t", users: {} };
}

test("C1-1 refused and skipped paths use no database and release every store", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const c = countD1(d1);
  const tracker = trackAllStores(t);
  const transport = withDiscordGlobalLimit(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } }), createDiscordGlobalLimit());
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
  const baseEnv = makeEnv(c, publicKey);
  const { DB: _db, ...effEnv } = baseEnv;
  const { AI: _ai, ...noAiEnv } = effEnv;

  const check = async <A>(label: string, expected: { readonly statements: number; readonly batches: number }, fn: () => Promise<A>): Promise<void> => {
    const measured = await c.measure(fn);
    assert.deepEqual(measured.counts, expected, label);
  };

  await check("handleRequest /calendar bad token", { statements: 0, batches: 0 }, () => handleRequest(new Request("https://tigerteam.gg/calendar/bad.ics"), baseEnv, { waitUntil() {} }));
  assert.equal(tracker.opens, 0);
  tracker.assertAllReleased();

  await check("routeCommand static", { statements: 0, batches: 0 }, () => run(c, routeCommand(cmd("me", ["me", "profile"]), NOW)));
  await check("runCommandSync stage skip", { statements: 0, batches: 0 }, () => run(c, runCommandSync({ ...effEnv, PUBLIC_SITE_ORIGIN: "https://stage.test" }, NOW, transport)));
  await check("rosterReminderCurrent expired", { statements: 0, batches: 0 }, () => run(c, rosterReminderCurrent("roster-reminder:1:0:100", NOW)));
  await check("runProfileSettings invalid", { statements: 0, batches: 0 }, () => run(c, runProfileSettings({ memberId: "u1", source: "discord", timezone: "Bad/Zone" })));
  await check("handleSeatsCommand invalid", { statements: 0, batches: 0 }, () => run(c, handleSeatsCommand(cmd("seats", ["seats"]), { env: effEnv, now: NOW })));
  await check("crewCommand invalid", { statements: 0, batches: 0 }, () => run(c, crewCommand(cmd("crew", ["crew"]), effEnv, transport)));
  await check("parseAwayText no AI", { statements: 0, batches: 0 }, () => run(c, parseAwayText(noAiEnv, { text: "away", actorId: "u1", requestId: "rq", memberTimeZone: "UTC", now: NOW })));
  await check("routeChatModel base set", { statements: 0, batches: 0 }, () => run(c, routeChatModel(effEnv, { id: "r1", now: NOW, direct: false, officer: false, base: "claude-opus-5-6", input: { text: "hi", signals: { repliesToMessage: false, mentionedMembers: 0, links: 0, attachments: 0 } } })));
  tracker.assertAllReleased();
});
