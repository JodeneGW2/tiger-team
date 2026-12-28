import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { INSTALL_ONE, NAMES, openFixture, RAID_CHANNEL, UPLOAD } from "./core/addon-fixture.ts";
import { routeCommand } from "../src/command-routes.ts";
import { handleLegendaryCommand, prepareLegendaryComponent } from "../src/legendary-commands.ts";
import { sendLegendaryNotices } from "../src/legendary-ops.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared, type WithDb } from "./run-effect.ts";

const message = Schema.Struct({ data: Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.String) }) }) });

async function dispatch(env: WithDb<Parameters<typeof handleLegendaryCommand>[1]["env"]>, actorId: string, menuPath: readonly [string, ...string[]], values: Readonly<Record<string, string | number>>, id: string, now: string) {
  const routed = await runTestEffect(env.DB, routeCommand({
    id, actorId, path: menuPath, token: "", channelId: null, name: menuPath[0], values: new Map(Object.entries(values)), users: {},
  }, now));

  const response = await runTestEffect(env, handleLegendaryCommand(routed, { env, now }));
  assert.ok(response, `${menuPath.join(" ")} routes to handleLegendaryCommand`);

  return response;
}

test("Legendary commands keep confirmation with the member, enforce actor boundaries, and show the copy audit", async () => {
  const f = await openFixture();

  try {
    const sent: string[] = [];

    const ctx = { now: UPLOAD, env: { DB: f.d1, DISCORD_BOT_TOKEN: "synthetic", FORM_SECRET: "synthetic",
      JOBS: { send: async ({ id }: { id: string }) => { sent.push(id); } } } };

    const routedCommand = async (actorId: string, menuPath: readonly [string, ...string[]], values: Readonly<Record<string, string | number>>) =>
      dispatch(ctx.env, actorId, menuPath, values, `${actorId}:${menuPath.join("-")}:${JSON.stringify(values)}`, UPLOAD);

    const invite = { action: "invite", member: "m1", reason: "Synthetic invitation" };
    const refused = await routedCommand("standin", ["officer", "loot", "legendary"], invite);
    assert.match(Schema.decodeUnknownSync(message)(await refused.json()).data.content, /Guild Master or Loot & Gear Officer/u);
    assert.deepEqual(sent, []);

    const outsiderOfficer = await routedCommand("outsider", ["officer", "loot", "legendary"], invite);
    assert.match(Schema.decodeUnknownSync(message)(await outsiderOfficer.json()).data.content, /Guild Master or Loot & Gear Officer/u);
    assert.deepEqual(sent, []);

    const accepted = await routedCommand("officer", ["officer", "loot", "legendary"], invite);
    assert.match(Schema.decodeUnknownSync(message)(await accepted.json()).data.content, /The member needs to confirm/u);
    assert.equal(sent.length, 1);

    const payload = Schema.decodeUnknownSync(Schema.Struct({
  recipient_id: Schema.String,
  message: Schema.Struct({
    components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) })),
  }),
}))(JSON.parse(String(f.rows("SELECT payload FROM jobs WHERE id = ?", sent[0] ?? "")[0]?.["payload"])));

    assert.equal(payload.recipient_id, "m1");
    const customId = payload.message.components[0]?.components[0]?.custom_id;
    assert.ok(customId);

    const confirm = (actorId: string, id = customId) => runPrepared(ctx.env, prepareLegendaryComponent({ id: `${actorId}:${id.slice(-6)}`, type: 3, actorId, customId: id,
      token: "", channelId: null, values: new Map(), selectedValues: [], messageId: null }, ctx));

    const tampered = `${customId.slice(0, -1)}${customId.endsWith("A") ? "B" : "A"}`;
    assert.equal(await confirm("m1", tampered), null, "tampered signature is rejected");

    const other = await confirm("m2");
    assert.ok(other);
    assert.match(Schema.decodeUnknownSync(message)(await other.json()).data.content, /couldn't find that record for you/u);
    const own = await confirm("m1");
    assert.ok(own);
    assert.match(Schema.decodeUnknownSync(message)(await own.json()).data.content, /You're in/u);
    assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'opt_in'"), [{ member_id: "m1" }]);

    const memberStatus = Schema.decodeUnknownSync(message)(await (await routedCommand("m1", ["me", "legendary"], { action: "status" })).json()).data;
    assert.match(memberStatus.content, /You're on the list/u);

    const outsiderMember = Schema.decodeUnknownSync(message)(await (await routedCommand("outsider", ["me", "legendary"], { action: "join" })).json()).data;
    assert.match(outsiderMember.content, /couldn't find your Legendary record/u);

    const outsiderList = Schema.decodeUnknownSync(message)(await (await routedCommand("outsider", ["loot", "legendary"], { raid: 1 })).json()).data;
    assert.match(outsiderList.content, /couldn't find that Legendary list/u);

    const memberList = Schema.decodeUnknownSync(message)(await (await routedCommand("m1", ["loot", "legendary"], {})).json()).data;
    assert.match(memberList.content, /Current season's opening Prized Main Spec order, fixed for the season/u);
    assert.match(memberList.content, /Qualified first, then recruits; late enrollees join the back/u);
    assert.doesNotMatch(memberList.content, /season-one|permanent/iu);

    const spoofed = await routedCommand("officer", ["officer", "loot", "legendary"], {
      action: "invite",
      member: "m2",
      reason: "Synthetic invitation two",
      details: JSON.stringify({ action: "retire", memberId: "m1" }),
    });

    assert.match(Schema.decodeUnknownSync(message)(await spoofed.json()).data.content, /The member needs to confirm/u);
    assert.deepEqual(f.rows("SELECT member_id FROM qm_chain_events WHERE kind = 'invite' ORDER BY id"), [{ member_id: "m1" }, { member_id: "m2" }]);

    assert.equal(await runTestEffect(ctx.env, handleLegendaryCommand({
      id: "unknown-subcommand", actorId: "officer", name: "legendary", path: ["legendary", "unknown"],
      token: "", channelId: null, values: new Map(Object.entries(invite)), users: {},
    }, ctx)), null);

    const copy = "1:Synthetic-audit:266151:1";
    f.database.prepare(`INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, recorded_at, decision)
      VALUES (?, 1, 1, 'Synthetic-audit:1', ?, ?)`).run(copy, UPLOAD, JSON.stringify({
      state: "delivered", main: NAMES.m1, unreported: [],
      record: {
        loot_open_at: null, lootMaster: "officer", skipped: { Absent: 1 }, receipts: [], custody: [], transfers: [],
        audit: [{ position: 1, member: NAMES.m1, tier: "recruit", reason: "Selected",
          last_change: { kind: "main", by: "m1", at: UPLOAD } }],
      },
    }));
    const audit = Schema.decodeUnknownSync(message)(await (await routedCommand("m1", ["loot", "legendary"], { copy, raid: 1 })).json()).data;
    assert.match(audit.content, /Loot master <@officer>/u);
    assert.match(audit.content, /1 · Absent/u);
    assert.match(audit.content, /main changed by <@m1> on 2026-09-18/u);
    assert.deepEqual(audit.allowed_mentions.parse, []);
  } finally {
    f.database.close();
  }
});

const dmChannelRequest = Schema.Struct({ recipient_id: Schema.String });

test("Repeating Legendary check retries undelivered activation DMs after 50007 and 50278 while preserving delivered and unrelated messages", async () => {
  const f = await openFixture();

  try {
    const sent: string[] = [];
    const posted: string[] = [];
    const standings = "300000000000000077";

    const dmChannels = new Map<string, string>([
      ["m1", "800000000000000001"],
      ["m2", "800000000000000002"],
      ["m3", "800000000000000003"],
      ["m4", "800000000000000004"],
    ]);

    const refusalByUser = new Map<string, { readonly code: 50007 | 50278; readonly step: "open" | "post" }>([
      ["m2", { code: 50007, step: "post" }],
      ["m3", { code: 50278, step: "open" }],
      ["m4", { code: 50007, step: "post" }],
    ]);

    let nextMessage = 1;

    const transport: typeof fetch = async (input, init) => {
      const url = String(input);

      if (url.endsWith("/users/@me/channels")) {
        const { recipient_id: memberId } = Schema.decodeUnknownSync(dmChannelRequest)(JSON.parse(String(init?.body ?? "{}")));
        const refusal = refusalByUser.get(memberId);

        if (refusal?.step === "open") return Response.json({ code: refusal.code, message: "Cannot send messages to this user" }, { status: 403 });

        return Response.json({ id: dmChannels.get(memberId) ?? "800000000000000099" });
      }

      if (init?.method !== "POST") return Response.json([]);

      for (const [memberId, channelId] of dmChannels) {
        if (!url.includes(`/channels/${channelId}/`)) continue;
        const refusal = refusalByUser.get(memberId);

        if (refusal?.step === "post") return Response.json({ code: refusal.code, message: "Cannot send messages to this user" }, { status: 403 });
        posted.push(`dm:${memberId}`);

        return Response.json({ id: `9000000000000000${String(nextMessage++).padStart(2, "0")}`, channel_id: channelId });
      }

      assert.ok(url.endsWith(`/channels/${standings}/messages`), "Legendary announcements belong in loot standings");
      posted.push(`channel:${standings}`);

      return Response.json({ id: `9000000000000000${String(nextMessage++).padStart(2, "0")}`, channel_id: standings });
    };

    const env = {
      DB: f.d1,
      DISCORD_APPLICATION_ID: "100000000000000001",
      DISCORD_GUILD_ID: "200000000000000001",
      DISCORD_BOT_TOKEN: "synthetic",
      DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
      DISCORD_LOOT_STANDINGS_CHANNEL_ID: standings,
      FORM_SECRET: "synthetic",
      JOBS: { send: async ({ id }: { readonly id: string }) => { sent.push(id); } },
    };

    const actor = { member_id: "raid-command" } as const;

    const drainQueued = async (at: string) => {
      const batch = sent.splice(0, sent.length);

      for (const id of batch) {
        const job = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id })));
        assert.ok(job, `queued job ${id} exists`);
        assert.equal(await runTestEffect(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(at))), true);
      }

      return batch;
    };

    const run = async (actorId: string, menuPath: readonly [string, ...string[]], values: Readonly<Record<string, string | number>>, id: string, now: string) => {
      const response = await dispatch(env, actorId, menuPath, values, id, now);

      return Schema.decodeUnknownSync(message)(await response.json()).data.content;
    };

    assert.match(await run("gm", ["officer", "loot", "legendary"], {
      action: "publish",
      reason: "Synthetic activation test",
      details: JSON.stringify({ classes: ["PRIEST", "SHAMAN", "DRUID"], roles: ["healer"], components: [] }),
    }, "publish-1", UPLOAD), /version 1 applies/u);
    await drainQueued(UPLOAD);

    for (const memberId of ["m1", "m2", "m3"] as const) {
      assert.match(await run(memberId, ["me", "legendary"], { action: "join" }, `join-${memberId}`, UPLOAD), /You're in/u);
    }

    await run("officer", ["officer", "loot", "legendary"], { action: "invite", member: "m4", reason: "Synthetic unrelated invite" }, "invite-m4", UPLOAD);
    const inviteBatch = await drainQueued("2026-09-18T19:11:00.000Z");
    assert.equal(inviteBatch.length, 1);
    const inviteJobId = inviteBatch[0];
    assert.ok(inviteJobId);
    const inviteJob = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: inviteJobId })));
    assert.equal(inviteJob?.state, "done");
    assert.equal(inviteJob?.result_ref, null);

    f.database.prepare(`INSERT INTO jobs (id, job_key, kind, payload, state, result_ref, created_at, updated_at)
      VALUES ('legendary:activation-notice:1', 'legendary:activation-notice:1', 'notice', json_object('channel_id', ?), 'done', 'sent', ?, ?)`)
      .run(RAID_CHANNEL, UPLOAD, UPLOAD);

    await run("officer", ["officer", "loot", "legendary"], { action: "check" }, "check-1", "2026-09-18T19:12:00.000Z");
    const firstBatch = await drainQueued("2026-09-18T19:12:30.000Z");

    assert.deepEqual([...firstBatch].sort(), [
      "legendary:activation-dm:1:m1",
      "legendary:activation-dm:1:m2",
      "legendary:activation-dm:1:m3",
      `legendary:activation-notice:1:${standings}`,
    ]);

    const noticeBefore = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: `legendary:activation-notice:1:${standings}` })));
    const m1Before = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: "legendary:activation-dm:1:m1" })));
    const m2Refused = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: "legendary:activation-dm:1:m2" })));
    const m3Refused = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: "legendary:activation-dm:1:m3" })));

    assert.equal(noticeBefore?.state, "done");
    assert.ok(noticeBefore?.result_ref);
    assert.equal(m1Before?.state, "done");
    assert.ok(m1Before?.result_ref);
    assert.equal(m2Refused?.state, "done");
    assert.equal(m2Refused?.result_ref, null);
    assert.equal(m3Refused?.state, "done");
    assert.equal(m3Refused?.result_ref, null);

    const checks = JSON.stringify({ checks: { F1: "Trade", F2: "Group", F3: "Lockout", F4: "Candidates" } });

    assert.match(await run("gm", ["officer", "loot", "legendary"], { action: "activate", details: checks }, "activate-blocked", "2026-09-18T19:13:00.000Z"), /wait for the notice/u);

    refusalByUser.delete("m2");
    refusalByUser.delete("m3");
    refusalByUser.delete("m4");

    await Promise.all([
      run("officer", ["officer", "loot", "legendary"], { action: "check" }, "check-2a", "2026-09-18T19:14:00.000Z"),
      run("officer", ["officer", "loot", "legendary"], { action: "check" }, "check-2b", "2026-09-18T19:14:00.000Z"),
    ]);

    assert.deepEqual([...sent].sort(), ["legendary:activation-dm:1:m2", "legendary:activation-dm:1:m3"], "concurrent repeated checks re-queue only undelivered activation DMs once each");
    assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: "legendary:activation-dm:1:m1" }))), m1Before, "delivered activation DM stays unchanged");
    assert.deepEqual(await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: `legendary:activation-notice:1:${standings}` }))), noticeBefore, "delivered channel notice stays unchanged");

    await drainQueued("2026-09-18T19:14:30.000Z");

    const m2Delivered = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: "legendary:activation-dm:1:m2" })));
    const m3Delivered = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: "legendary:activation-dm:1:m3" })));
    assert.equal(m2Delivered?.state, "done");
    assert.ok(m2Delivered?.result_ref);
    assert.equal(m3Delivered?.state, "done");
    assert.ok(m3Delivered?.result_ref);

    await run("officer", ["officer", "loot", "legendary"], { action: "check" }, "check-3", "2026-09-18T19:15:00.000Z");
    assert.deepEqual(sent, [], "repeating check after all DMs delivered queues nothing");

    const inviteRecordId = Number(inviteJobId.split(":")[2]);
    await runTestEffect(env, sendLegendaryNotices(env, { text: "Confirm.", dm: { memberId: "m4", text: "Confirm.", button: "invite", id: inviteRecordId } }, "repeat-invite", "2026-09-18T19:15:30.000Z"));
    assert.deepEqual(sent, [], "unrelated refused invite DM is not retried");
    assert.equal((await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: inviteJobId }))))?.result_ref, null);

    assert.deepEqual(posted.filter(entry => entry.startsWith("dm:")), ["dm:m1", "dm:m2", "dm:m3"]);
    assert.equal(posted.filter(entry => entry === `channel:${standings}`).length, 2, "only publish announcement and first activation notice post to the channel");
    env.DISCORD_LOOT_STANDINGS_CHANNEL_ID = "300000000000000078";
    assert.match(await run("gm", ["officer", "loot", "legendary"], { action: "activate", details: checks }, "different-channel", "2026-09-18T19:15:50.000Z"), /wait for the notice/u);
    env.DISCORD_LOOT_STANDINGS_CHANNEL_ID = standings;
    assert.match(await run("gm", ["officer", "loot", "legendary"], { action: "activate", details: checks }, "activate-ok", "2026-09-18T19:16:00.000Z"), /I recorded the start checks/u);

    f.database.exec(`INSERT INTO raids (id, starts_at, ends_at, instance, size, status, season_id)
      VALUES (2, '2026-09-18T20:00:00Z', '2026-09-18T22:00:00Z', 'Synthetic', 40, 'scheduled', 1)`);
    const device = await f.device("officer", "2026-09-18T19:17:00.000Z");
    const state = await f.data.state(device.id, "2026-09-18T19:30:00.000Z", { raidId: 2, installId: INSTALL_ONE, addonVersion: "0.14.16" });
    assert.equal(state.chains?.[0]?.version, 1, "the same evening's addon package includes the activated first version");
  } finally {
    f.database.close();
  }
});
