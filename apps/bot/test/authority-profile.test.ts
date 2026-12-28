import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { signRunToken, type RunClaims } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { verifyAuthorityProfile } from "../../../tools/conformance/src/conformance.ts";
import { fakePi } from "./bot-loop-fixture.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import {
  ACTOR_IDS,
  ATTENDANCE_RAID_ID,
  MEMBERS_CHANNEL_ID,
  STRATEGY_POST_ID,
  buildProfileVectors,
  caseId,
  createOfflineStack,
  evaluateTigerTeamProfile,
  seedAuthorityScope,
  type ProfileSurface,
} from "./authority-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPrepared } from "./run-effect.ts";

const ACTIVE_MEMBERS = ["member", "social_member", "officer", "raid_lead", "gm"] as const;

const INACTIVE_ACTORS = ["non_member", "left_member", "left_officer"] as const;

const OFFICER_ACTORS = ["officer", "raid_lead", "gm"] as const;

const ALL_PLACES = ["dm", "channel", "members_channel", "officers_channel"] as const;

test("verifyAuthorityProfile matches Tiger Team HTTP and chat evaluators across every case", async () => {
  const vectors = buildProfileVectors();
  assert.ok(vectors.length > 0);

  const evaluated = await evaluateTigerTeamProfile(vectors);

  const httpReport = verifyAuthorityProfile(vectors, input => {
    const observation = evaluated.byId.get(caseId(input));
    assert.ok(observation !== undefined, `missing HTTP observation for ${caseId(input)}`);

    return observation.http;
  });

  assert.deepEqual(httpReport, { total: vectors.length, passed: vectors.length, mismatches: [] });

  const chatReport = verifyAuthorityProfile(vectors, input => {
    const observation = evaluated.byId.get(caseId(input));
    assert.ok(observation !== undefined, `missing chat observation for ${caseId(input)}`);

    return observation.chat;
  });

  assert.deepEqual(chatReport, { total: vectors.length, passed: vectors.length, mismatches: [] });

  for (const actor of ACTIVE_MEMBERS) {
    for (const place of ALL_PLACES) {
      const id = caseId({ actor, place, family: "read", tool: "guild_professions", target: "none" });
      const observation = evaluated.byId.get(id);
      assert.ok(observation !== undefined, id);
      assert.equal(observation.chatListed, true, `${id} is listed in toolbox`);
      assert.equal(observation.chat, "allow", `${id} is allowed by chat toolbox`);
      assert.equal(observation.http, "allow", `${id} is allowed by HTTP route`);
      assert.equal(observation.httpStatus, 200, `${id} HTTP status`);
    }
  }

  for (const actor of INACTIVE_ACTORS) {
    for (const place of ALL_PLACES) {
      const id = caseId({ actor, place, family: "read", tool: "guild_professions", target: "none" });
      const observation = evaluated.byId.get(id);
      assert.ok(observation !== undefined, id);
      assert.equal(observation.chat, "deny", `${id} is refused by chat toolbox`);
      assert.equal(observation.http, "deny", `${id} is refused by HTTP route`);
    }
  }

  for (const actor of OFFICER_ACTORS) {
    for (const place of ["channel", "members_channel"] as const) {
      const channelId = caseId({ actor, place, family: "read", tool: "guild_time_off", target: "none" });
      const channelObservation = evaluated.byId.get(channelId);
      assert.ok(channelObservation !== undefined, channelId);
      assert.equal(channelObservation.chatListed, false, `${channelId} is omitted from toolbox`);
      assert.equal(channelObservation.chat, "deny", `${channelId} is refused by chat toolbox`);
      assert.equal(channelObservation.http, "deny", `${channelId} is refused by HTTP route`);
      assert.equal(channelObservation.httpStatus, 403, `${channelId} HTTP status`);
    }

    for (const place of ["dm", "officers_channel"] as const) {
      const id = caseId({ actor, place, family: "read", tool: "guild_time_off", target: "none" });
      const observation = evaluated.byId.get(id);
      assert.ok(observation !== undefined, id);
      assert.equal(observation.chatListed, true, `${id} is listed in toolbox`);
      assert.equal(observation.chat, "allow", `${id} is allowed by chat toolbox`);
      assert.equal(observation.http, "allow", `${id} is allowed by HTTP route`);
      assert.equal(observation.httpStatus, 200, `${id} HTTP status`);
    }
  }

  for (const place of ["dm", "officers_channel"] as const) {
    for (const actor of ["raid_lead", "gm"] as const) {
      const id = caseId({ actor, place, family: "read", tool: "raid_attendance", target: "none" });
      const observation = evaluated.byId.get(id);
      assert.ok(observation !== undefined, id);
      assert.equal(observation.chat, "allow", `${id} chat`);
      assert.equal(observation.http, "allow", `${id} http`);
    }

    const officerId = caseId({ actor: "officer", place, family: "read", tool: "raid_attendance", target: "none" });
    const officerObservation = evaluated.byId.get(officerId);
    assert.ok(officerObservation !== undefined, officerId);
    assert.equal(officerObservation.chat, "deny", `${officerId} chat`);
    assert.equal(officerObservation.http, "deny", `${officerId} http`);
  }

  for (const vector of vectors) {
    if (vector.input.actor !== "raid_lead" || vector.input.tool === "raid_attendance") continue;

    const peerId = caseId({ ...vector.input, actor: "officer" });
    const raidLead = evaluated.byId.get(vector.id);
    const officer = evaluated.byId.get(peerId);
    assert.ok(raidLead !== undefined && officer !== undefined);
    assert.equal(raidLead.chat, officer.chat, `${vector.id} chat matches officer`);
    assert.equal(raidLead.http, officer.http, `${vector.id} HTTP matches officer`);
  }

  assert.equal(evaluated.otherReminderStillOpen, true, "other member reminder stays open");
  assert.equal(evaluated.otherNoticeStillPresent, true, "other member away notice stays present");
  assert.deepEqual(evaluated.leakedOtherRecordInOwnRead, [], "own reads never return another member record");

  const expectedAllowedReads = vectors.filter(
    vector => vector.expected === "allow" && vector.input.family === "read",
  ).length * 2;

  assert.equal(expectedAllowedReads, 274, "137 allowed read vectors run on both surfaces");
  assert.equal(evaluated.verifiedAllowedReads, expectedAllowedReads, "every allowed read is verified non-empty and well-formed");

  const expectedAllowedWrites = vectors.filter(
    vector => vector.expected === "allow" && vector.input.family === "write",
  ).length * 2;

  assert.equal(expectedAllowedWrites, 140, "70 allowed write vectors run on both surfaces");
  assert.equal(evaluated.verifiedAllowedWrites, expectedAllowedWrites, "every allowed write is verified against state");

  const writeTools = new Set(["remove_my_time_off", "cancel_reminder", "channel_create", "manage_surveys", "post_to_channel"]);

  const expectedDeniedWrites = vectors.filter(
    vector => vector.expected === "deny" && writeTools.has(vector.input.tool),
  ).length * 2;

  assert.equal(expectedDeniedWrites, 316, "158 denied write-tool vectors run on both surfaces");
  assert.equal(evaluated.verifiedDeniedWrites, expectedDeniedWrites, "every denied write-tool call leaves protected records unchanged");

  const forgedReport = verifyAuthorityProfile(vectors, input => {
    if (input.actor === "member" && input.tool === "guild_time_off" && input.family === "read") {
      return "allow";
    }

    const observation = evaluated.byId.get(caseId(input));
    assert.ok(observation !== undefined);

    return observation.http;
  });

  assert.deepEqual(
    forgedReport.mismatches.map(item => item.id).sort(),
    [
      "member/channel/read/guild_time_off/none",
      "member/dm/read/guild_time_off/none",
      "member/members_channel/read/guild_time_off/none",
      "member/officers_channel/read/guild_time_off/none",
    ],
  );
});

function profileFailure(surface: ProfileSurface, id: string) {
  return (error: Error) => error instanceof assert.AssertionError && error.message.includes(`${surface}:${id} (`);
}

test("authority profile fails when an allowed write is a no-op", async () => {
  const byId = new Map(buildProfileVectors().map(vector => [vector.id, vector]));
  const surfaces: readonly ProfileSurface[] = ["chat", "http"];

  const samples: readonly { readonly id: string; readonly reply: string }[] = [
    { id: "member/dm/write/remove_my_time_off/own", reply: JSON.stringify({ outcome: "removed", message: "Removed." }) },
    { id: "member/dm/write/cancel_reminder/own", reply: JSON.stringify({ outcome: "cancelled", message: "Cancelled." }) },
    { id: "officer/dm/write/channel_create/none", reply: JSON.stringify({ ok: true, changeId: "noop", changes: [], undo: "not available" }) },
    { id: "gm/dm/write/manage_surveys/none", reply: JSON.stringify({ outcome: "saved", message: "Saved." }) },
    { id: "officer/dm/write/post_to_channel/none", reply: JSON.stringify({ outcome: "preview", id: 1, text: "Saved." }) },
  ];

  for (const sample of samples) {
    const vector = byId.get(sample.id);
    assert.ok(vector !== undefined, `missing vector ${sample.id}`);

    for (const surface of surfaces) {
      await assert.rejects(evaluateTigerTeamProfile([vector], {
        intercept: call => (call.surface === surface && call.id === sample.id ? sample.reply : undefined),
      }), profileFailure(surface, sample.id), sample.id);
    }
  }
});

test("authority profile fails when an allowed read returns an empty or malformed reply", async () => {
  const vectors = buildProfileVectors();
  const byId = new Map(vectors.map(vector => [vector.id, vector]));
  const surfaces: readonly ProfileSurface[] = ["chat", "http"];

  const samples: readonly { readonly id: string; readonly replies: readonly string[] }[] = [
    {
      id: "member/dm/read/raid_schedule/none",
      replies: [
        "[]",
        "{}",
        "",
        JSON.stringify([{ id: 3, title: "Hyjal Summit" }]),
        JSON.stringify([{
          id: 3,
          title: "Hyjal Summit",
          instance: "Hyjal Summit",
          size: 20,
          starts_at: "2026-12-21T02:00:00.000Z",
          is_optional: 0,
          status: "planned",
          kind: "official",
          crew: null,
          discord_start: "<t:1797818400:F>",
        }]),
      ],
    },
    {
      id: "member/dm/read/guild_crafts/none",
      replies: [
        "{}",
        "[]",
        JSON.stringify({ matches: [] }),
        "",
        JSON.stringify({ basis: "in_game_scan", hasMore: false, matches: [{ character: "Aldwyn" }] }),
        JSON.stringify({
          basis: "in_game_scan",
          hasMore: false,
          matches: [{
            character: "Aldwyn",
            main: null,
            profession: "alchemy",
            skill: 375,
            max_skill: 375,
            recipe_name: "Flask",
            item_name: "Flask",
            item_id: 1,
            recipe_id: 1,
            category: null,
            scanned_at: 100,
          }],
        }),
      ],
    },
    {
      id: "member/dm/read/my_reminders/own",
      replies: [
        "{}",
        "[]",
        JSON.stringify({ count: 0, reminders: [] }),
        "",
        JSON.stringify({ count: 1, reminders: [{ reminderId: "r1", text: "Bring flasks" }] }),
        JSON.stringify({
          count: 1,
          limit: 20,
          untrusted: "Data.",
          reminders: [{ reminderId: "r1", text: "Bring flasks", discordTime: "<t:1:F>", timeZone: "UTC" }],
        }),
      ],
    },
    {
      id: "member/dm/read/my_time_off/own",
      replies: [
        "{}",
        "[]",
        JSON.stringify({ count: 0, notices: [] }),
        "",
        JSON.stringify({ today: "2026-12-17", count: 1, more: 0, notices: [{ noticeId: "n1" }] }),
        JSON.stringify({
          today: "2026-12-17",
          count: 1,
          more: 0,
          notices: [{ noticeId: "n1", from: "2027-01-01", reason: "travel" }],
        }),
      ],
    },
    {
      id: "officer/dm/read/guild_time_off/none",
      replies: [
        "{}",
        "[]",
        JSON.stringify({ basis: "test", count: 0, notices: [] }),
        "",
        JSON.stringify({ basis: "Notices.", count: 1, notices: [{ member: "Aldwyn", from: "2027-01-01" }] }),
        JSON.stringify({
          basis: "Notices.",
          today: "2026-12-17",
          range: { from: "2026-12-17", to: null },
          count: 1,
          truncated: false,
          notices: [{ member: "Aldwyn", mention: "<@1>", from: "2027-01-01", reason: "travel" }],
        }),
      ],
    },
    {
      id: "officer/dm/read/guild_professions/none",
      replies: [
        "{}",
        "[]",
        JSON.stringify({ basis: "test", counts: [] }),
        "",
        JSON.stringify({ basis: "Saved.", counts: [{ label: "Alchemy", mains: 1, characters: 1 }] }),
        JSON.stringify({
          basis: "Saved.",
          coverageMinimumMains: 2,
          plannedCharacters: 0,
          plannedMains: 0,
          undecidedCharacters: 0,
          flexibleCharacters: 0,
          mainsWithoutPlan: 0,
          missingMainPlans: [],
          undecidedPlans: [],
          counts: [{ label: "Alchemy", slot: "primary", mains: 1, characters: 1 }],
          shortages: [],
        }),
      ],
    },
    {
      id: "officer/members_channel/read/read_strategy_post/none",
      replies: ["{}", "[]", "", JSON.stringify({ thread: { id: STRATEGY_POST_ID, name: "plan" }, untrusted: "Data.", truncated: false, messages: [] })],
    },
    {
      id: "officer/members_channel/read/read_channel_messages/none",
      replies: ["{}", "[]", "", JSON.stringify({ channel: "members-lounge", untrusted: "Data.", messages: [] })],
    },
    {
      id: "raid_lead/officers_channel/read/raid_attendance/none",
      replies: ["{}", "[]", "", JSON.stringify({ raid: { id: ATTENDANCE_RAID_ID }, attendedCount: 0 })],
    },
  ];

  for (const sample of samples) {
    const vector = byId.get(sample.id);
    assert.ok(vector !== undefined, `missing vector ${sample.id}`);

    for (const surface of surfaces) {
      for (const reply of sample.replies) {
        await assert.rejects(evaluateTigerTeamProfile([vector], {
          intercept: call => (call.surface === surface && call.id === sample.id ? reply : undefined),
        }), profileFailure(surface, sample.id), JSON.stringify(reply));
      }
    }
  }
});

const decodeWriteArgs = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({
    noticeId: Schema.optionalKey(Schema.String),
    reminderId: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    campaign: Schema.optionalKey(Schema.String),
    channel: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String),
  })),
);

test("authority profile fails when a denied write mutates a protected record", async () => {
  const vectors = buildProfileVectors();
  const byId = new Map(vectors.map(vector => [vector.id, vector]));
  const surfaces: readonly ProfileSurface[] = ["chat", "http"];

  const samples = [
    "member/dm/write/remove_my_time_off/other",
    "social_member/dm/write/remove_my_time_off/own",
    "member/dm/write/cancel_reminder/other",
    "member/dm/write/channel_create/none",
    "officer/dm/write/manage_surveys/none",
    "member/dm/write/post_to_channel/none",
    "member/dm/read/cancel_reminder/own",
  ] as const;

  for (const sampleId of samples) {
    const vector = byId.get(sampleId);
    assert.ok(vector !== undefined, `missing vector ${sampleId}`);

    for (const surface of surfaces) {
      await assert.rejects(evaluateTigerTeamProfile([vector], {
        afterCall: (call, stack) => {
          if (call.surface !== surface || call.id !== sampleId) return;

          const args = decodeWriteArgs(call.args);

          if (call.input.tool === "remove_my_time_off" && args.noticeId !== undefined) {
            stack.database.prepare("DELETE FROM absences WHERE removal_token = ?").run(args.noticeId);
          } else if (call.input.tool === "cancel_reminder" && args.reminderId !== undefined) {
            stack.database.prepare("UPDATE member_reminders SET status = 'cancelled' WHERE id = ?").run(args.reminderId);
          } else if (call.input.tool === "channel_create" && args.name !== undefined) {
            const first = stack.sim.channels[0];
            assert.ok(first !== undefined);
            stack.sim.channels.push({ ...first, id: "709999999999999999", name: args.name });
          } else if (call.input.tool === "manage_surveys" && args.campaign !== undefined) {
            stack.database.prepare("UPDATE survey_campaigns SET version = version + 1 WHERE id = ?").run(args.campaign);
          } else if (call.input.tool === "post_to_channel" && args.channel !== undefined && args.text !== undefined) {
            stack.database.prepare("INSERT INTO channel_posts (request_id, call_id, requester_id, target_channel_id, content, status, preview_channel_id, created_at) VALUES ('mut', 'mut', ?, ?, ?, 'draft', ?, ?)").run(ACTOR_IDS.member, args.channel, args.text, args.channel, stack.now);
          }
        },
      }), profileFailure(surface, sampleId), sampleId);
    }
  }
});

const decodeToolEnvelope = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.optionalKey(Schema.String), isError: Schema.optionalKey(Schema.Boolean) }));

test("authority profile covers forum strategy reads, unconfigured officers threads, public member replies, and tainted posts", async t => {
  const stack = createOfflineStack();
  t.after(() => stack.close());
  await seedAuthorityScope(stack);

  const view = String(1n << 10n);
  const extraOfficers = "702000000000000210";
  const extraThread = "702000000000000211";
  const general = fixtureId("channel.general");
  const officers = fixtureId("channel.officers-chat");

  const officerOverwrites = [
    { id: GUILD_ID, type: 0 as const, allow: "0", deny: view },
    { id: fixtureId("role.officer"), type: 0 as const, allow: view, deny: "0" },
  ];

  stack.sim.channels.push(
    { id: extraOfficers, name: "lead-room", type: 0, parent_id: null, position: 210, topic: null, permission_overwrites: officerOverwrites },
    { id: extraThread, name: "lead-thread", type: 11, parent_id: extraOfficers, position: 211, topic: null, permission_overwrites: officerOverwrites },
  );

  const runTool = async (actorId: string, channelId: string, dm: boolean, family: "read" | "write", tool: string, args: Readonly<Record<string, string | number | boolean>>, transport: typeof fetch = stack.transport, existingRun?: string) => {
    const channel = dm ? stack.sim.openDm(actorId) : channelId;
    let runId = existingRun;

    if (runId === undefined) {
      if (dm) stack.database.prepare("INSERT OR IGNORE INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(channel, actorId, stack.now);
      runId = stack.sim.say(channel, actorId, "hello");
      await stack.hook(runId, channel, actorId, "hello", null, dm);
      stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run(new Date(Date.now() + 60_000).toISOString(), runId);
    }

    const claims: RunClaims = { v: 1, requester: actorId, guild: GUILD_ID, channel, dm, run: runId, exp: Math.floor(Date.now() / 1_000) + 300 };
    const token = await signRunToken(RUN_TOKEN_SECRET, claims);
    const response = await runPrepared(stack.env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: crypto.randomUUID(), arguments: JSON.stringify(args) }) }), stack.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), stack.now));
    const body = decodeToolEnvelope(await response.json());

    return { runId, status: response.status, text: body.text ?? "" };
  };

  const inForum = await runTool(ACTOR_IDS.raid_lead, STRATEGY_POST_ID, false, "read", "read_strategy_post", {});

  assert.equal(inForum.status, 200);
  assert.match(inForum.text, /Synthetic strategy forum note/u);

  const inPublic = await runTool(ACTOR_IDS.raid_lead, general, false, "read", "read_strategy_post", { thread: STRATEGY_POST_ID });

  assert.match(inPublic.text, /"error"/u);
  assert.equal(inPublic.text.includes("Synthetic strategy forum note"), false);

  const inExtra = await runTool(ACTOR_IDS.raid_lead, extraOfficers, false, "read", "raid_attendance", { raid: ATTENDANCE_RAID_ID });

  assert.equal(inExtra.status, 200);
  assert.match(inExtra.text, /"attendedCount":1/u);

  const threadTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname === `/api/v10/guilds/${GUILD_ID}/channels` && (init?.method ?? "GET") === "GET") {
      const response = await stack.transport(input, init);
      const list = Schema.decodeUnknownSync(Schema.Array(Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)])))(await response.json());

      return Response.json(list.filter(item => item.id !== extraThread));
    }

    return await stack.transport(input, init);
  };

  const inThread = await runTool(ACTOR_IDS.raid_lead, extraThread, false, "read", "raid_attendance", { raid: ATTENDANCE_RAID_ID }, threadTransport);

  assert.equal(inThread.status, 200);
  assert.match(inThread.text, /"attendedCount":1/u);

  const stats = await runTool(ACTOR_IDS.officer, "", true, "read", "application_stats", {});

  assert.equal(stats.status, 200);
  const toMembers = await runTool(ACTOR_IDS.officer, "", true, "write", "post_to_channel", { channel: MEMBERS_CHANNEL_ID, text: "Update ready." }, stack.transport, stats.runId);
  const toGeneral = await runTool(ACTOR_IDS.officer, "", true, "write", "post_to_channel", { channel: general, text: "Update ready." }, stack.transport, stats.runId);
  const toOfficers = await runTool(ACTOR_IDS.officer, "", true, "write", "post_to_channel", { channel: officers, text: "Update ready." }, stack.transport, stats.runId);

  for (const drafted of [toMembers, toGeneral, toOfficers]) assert.match(drafted.text, /"outcome":"preview"/u);

  const memberPost = await runTool(ACTOR_IDS.member, general, false, "write", "post_to_channel", { channel: general, text: "Hello" });

  assert.equal(memberPost.status, 403);

  const publicPi = fakePi([[{ name: "guild_professions", arguments: {} }]], "Quibblethorp handles enchanting.");
  const publicStack = new Stack({ service: publicPi.service, gateway: { stats: new Map() } }, 2);
  t.after(() => publicStack.close());
  await seedAuthorityScope(publicStack);
  const publicReply = await publicStack.mention(general, ACTOR_IDS.member, "who does enchanting");

  assert.match(publicReply.text, /Quibblethorp/u);
  assert.equal(publicStack.sim.dms.size, 0);

  const membersPi = fakePi([[{ name: "guild_professions", arguments: {} }]], "Quibblethorp handles enchanting.");
  const membersStack = new Stack({ service: membersPi.service, gateway: { stats: new Map() } }, 3);
  t.after(() => membersStack.close());
  await seedAuthorityScope(membersStack);
  const membersReply = await membersStack.mention(MEMBERS_CHANNEL_ID, ACTOR_IDS.member, "who does enchanting");

  assert.match(membersReply.text, /Quibblethorp/u);
  assert.equal(membersStack.sim.dms.size, 0);
});
