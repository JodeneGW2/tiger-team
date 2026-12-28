import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { eventOfficerTools } from "../src/agent-parity-events.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { chatTool } from "../src/capabilities/chat-tool.ts";
import {
  EventsLauncher,
  FunnelReport,
  postEventsLauncherAction,
  postFunnelReportAction,
  ProfessionReminder,
  professionReminderAction,
} from "../src/capabilities/event-posts.ts";
import type { RunMember } from "../src/capabilities/events.ts";
import type { EventMemberEnv } from "../src/events-access.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { type WithDb, runPure, runFake } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

async function rejection(call: Promise<string>) {
  try {
    await call;
  } catch (error) {
    return error;
  }

  return assert.fail("the call did not reject");
}

const TEST_CHANNEL = "200000000000000001";

const TEST_OFFICER: RunMember = {
  memberId: "100000000000000001",
  displayName: "Officer One",
  roles: ["300000000000000001"],
  canManage: true,
  isOwner: false,
};

const TEST_MEMBER: RunMember = { ...TEST_OFFICER, canManage: false };

const BASE_EVENT_ENV: WithDb<EventMemberEnv> = {
  DB: { prepare: () => assert.fail("DB should not run before setup checks pass") },
  FORM_SECRET: "synthetic-secret",
  DISCORD_BOT_TOKEN: "synthetic-token",
  DISCORD_GUILD_ID: "400000000000000001",
};

const UNUSED_TRANSPORT: typeof fetch = async () => assert.fail("Discord transport should not run");

test("the reminder preview ignores a __proto__ field before checking the action", async () => {
  const tool = chatTool(professionReminderAction, Context.make(ProfessionReminder, null));

  assert.equal(await runFake(tool.run('{"action":"preview","__proto__":null}')), '{"error":"The profession reminder is not set up. Nothing was sent."}');
  assert.equal(await runFake(tool.run('{"action":"preview","__proto__":1e400}')), '{"error":"The profession reminder is not set up. Nothing was sent."}');
  assert.equal(await runFake(tool.run('{"action":"preview","__proto__":null,"text":""}')), '{"error":"Give reminder text of 1 to 1800 characters, or leave it out. Nothing was sent."}');
  assert.equal(await runFake(tool.run(`{"action":"post","channel":"${TEST_CHANNEL}","__proto__":null}`)), '{"error":"The profession reminder is not set up. Nothing was posted."}');
});

test("a number outside the JSON decoder range gets the group refusal", async () => {
  const tool = chatTool(professionReminderAction, Context.make(ProfessionReminder, null));
  const groupRefusal = '{"error":"Give action preview or post. Nothing was changed."}';

  assert.equal(await runFake(tool.run('{"action":"preview","text":1e400}')), groupRefusal);
  assert.equal(await runFake(tool.run('{"action":"preview","nested":[1e400]}')), groupRefusal);
  assert.equal(await runFake(tool.run(`{"action":"post","channel":"${TEST_CHANNEL}","text":1e400}`)), groupRefusal);
  assert.equal(await runFake(tool.run('{"action":"__proto__"}')), groupRefusal);
  assert.equal(await runFake(tool.run('{"action":"constructor"}')), groupRefusal);
  assert.equal(await runFake(tool.run('{"__proto__":{"action":"preview"}}')), groupRefusal);
});

test("event-post contracts keep their distinct names, schemas, access, and annotations", () => {
  const expectedAccess = { access: "write", who: "officer", where: "anywhere", private: true, confirmation: true };
  const actions = [postEventsLauncherAction, postFunnelReportAction, professionReminderAction] as const;

  for (const action of actions) {
    assert.deepEqual(action.contract.access, expectedAccess, action.contract.name);
    assert.deepEqual(action.contract.annotations, { readOnly: false }, action.contract.name);
    const serialized = JSON.stringify(action.contract.parameters);

    assert.equal(serialized.includes('"$ref"'), false, action.contract.name);
    assert.equal(serialized.includes('"$defs"'), false, action.contract.name);
  }

  assert.deepEqual(toolDefinition(postEventsLauncherAction.contract).function.parameters, {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { confirm: { type: "boolean", description: "true only after the officer said yes to the post in this chat." } },
    additionalProperties: false,
  });
  assert.equal(JSON.stringify(toolDefinition(postFunnelReportAction.contract).function.parameters), JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {},
    additionalProperties: false,
  }));

  const reminderParameters = toolDefinition(professionReminderAction.contract).function.parameters;

  assert.deepEqual(reminderParameters, {
    type: "object",
    properties: {
      channel: { type: "string", pattern: "^\\d{17,20}$", description: "The channel id from list_channels." },
      text: { type: "string", maxLength: 1800, description: "The reminder text, 1 to 1800 characters. Leave out to use the saved draft." },
      confirm: { type: "boolean", description: "true only after the officer said yes to the post in this chat." },
      action: { type: "string", enum: ["preview", "post"] },
    },
    required: ["action"],
    additionalProperties: false,
  });
  assert.deepEqual(Object.keys(Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }))(reminderParameters).properties), ["channel", "text", "confirm", "action"]);
});

test("event-post capabilities enforce input, availability, D1 rank, and live Discord role order without accidental sends", async () => {
  const trace: string[] = [];
  let refusal: { readonly error: string } | null = null;
  let member: RunMember | null = TEST_OFFICER;
  let canPost = true;
  let leaks: readonly string[] = [];
  let targetResult: { readonly channelId: string } | { readonly error: string } = { channelId: "500000000000000001" };
  let launcherQueueResult: { readonly channelId: string } | { readonly error: string } = { channelId: "500000000000000001" };
  let funnelResult = { posted: true, message: "Posting the funnel report in #bot-log." };
  let digest = "abc123";

  const officers = {
    refusal: () => Effect.sync(() => {
      trace.push("refusal");

      return refusal;
    }),
    member: () => Effect.sync(() => {
      trace.push("member");

      return member;
    }),
    callKey: () => Effect.sync(() => {
      trace.push(`key:${digest}`);

      return digest;
    }),
  };

  const launcher = chatTool(postEventsLauncherAction, Context.make(EventsLauncher, {
    ...officers,
    target: () => Effect.sync(() => {
      trace.push("launcher.target");

      return targetResult;
    }),
    queue: (_actor, key) => Effect.sync(() => {
      trace.push(`launcher.queue:${key}`);

      return launcherQueueResult;
    }),
  }));

  const funnel = chatTool(postFunnelReportAction, Context.make(FunnelReport, {
    ...officers,
    queue: key => Effect.sync(() => {
      trace.push(`funnel.queue:${key}`);

      return funnelResult;
    }),
  }));

  const reminder = chatTool(professionReminderAction, Context.make(ProfessionReminder, {
    ...officers,
    draft: "Saved draft.",
    canPost: (_actor, channel) => Effect.sync(() => {
      trace.push(`reminder.canPost:${channel}`);

      return canPost;
    }),
    leaks: text => {
      trace.push(`reminder.leaks:${JSON.stringify(text)}`);

      return leaks;
    },
    preview: (text, key) => Effect.sync(() => {
      trace.push(`reminder.preview:${key}:${JSON.stringify(text)}`);
    }),
    post: (channel, text, key) => Effect.sync(() => {
      trace.push(`reminder.post:${channel}:${key}:${JSON.stringify(text)}`);
    }),
  }));

  for (const bad of ["{", "", "null", "[]", '{"confirm":null}', '{"confirm":"true"}', '{"extra":1}', '{"confirm":1e400}']) {
    assert.equal(await runFake(launcher.run(bad)), '{"error":"Give confirm true only after the officer says yes. Nothing was posted."}', bad);
  }

  for (const bad of ["{", "", "null", "[]", '{"extra":1}', '{"extra":null}', '{"a":1e400}']) {
    assert.equal(await runFake(funnel.run(bad)), '{"error":"This tool takes no arguments. Send an empty object. Nothing was posted."}', bad);
  }

  assert.equal(await runFake(reminder.run(`{"action":"preview","channel":"${TEST_CHANNEL}"}`)), '{"error":"Give reminder text of 1 to 1800 characters, or leave it out. Nothing was sent."}');
  assert.equal(await runFake(reminder.run('{"action":"post","channel":"not-an-id"}')), '{"error":"Give the channel id and, after the officer says yes, confirm true. Nothing was posted."}');
  assert.deepEqual(trace, []);

  refusal = { error: "Only current officers and the GM can do this. Nothing was changed." };
  assert.equal(await runFake(launcher.run('{"confirm":true}')), JSON.stringify(refusal));
  assert.equal(await runFake(funnel.run("{}")), JSON.stringify(refusal));
  assert.equal(await runFake(reminder.run('{"action":"preview"}')), JSON.stringify(refusal));
  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","confirm":true}`)), JSON.stringify(refusal));
  assert.deepEqual(trace, ["refusal", "refusal", "refusal", "refusal"]);
  trace.length = 0;

  refusal = null;
  member = null;
  assert.equal(await runFake(launcher.run('{"confirm":true}')), '{"error":"Guild membership could not be checked. Nothing was posted."}');
  assert.equal(await runFake(reminder.run('{"action":"preview"}')), '{"error":"Guild membership could not be checked. Nothing was posted."}');
  member = TEST_MEMBER;
  assert.equal(await runFake(funnel.run("{}")), '{"error":"Only a current officer or the guild owner can do this. Nothing was posted."}');
  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","confirm":true}`)), '{"error":"Only a current officer or the guild owner can do this. Nothing was posted."}');
  assert.deepEqual(trace, ["refusal", "member", "refusal", "member", "refusal", "member", "refusal", "member"]);
  trace.length = 0;

  member = TEST_OFFICER;
  assert.equal(await runFake(launcher.run("{}")), JSON.stringify({ outcome: "preview", channel: "#lfg", message: "Nothing was posted. The button goes to #lfg. Ask the officer to confirm, then call again with confirm true." }));
  assert.equal(await runFake(launcher.run('{"confirm":false}')), JSON.stringify({ outcome: "preview", channel: "#lfg", message: "Nothing was posted. The button goes to #lfg. Ask the officer to confirm, then call again with confirm true." }));
  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","text":"  Keep spaces  "}`)), JSON.stringify({ outcome: "preview", channel: `<#${TEST_CHANNEL}>`, text: "  Keep spaces  ", message: "Nothing was posted. Show the text to the officer and ask them to confirm, then call again with confirm true." }));
  assert.deepEqual(trace, ["refusal", "member", "launcher.target", "refusal", "member", "launcher.target", "refusal", "member", `reminder.canPost:${TEST_CHANNEL}`, `reminder.leaks:${JSON.stringify("  Keep spaces  ")}`]);
  trace.length = 0;

  const exactMax = ` ${"x".repeat(1_799)}`;

  assert.equal(await runFake(reminder.run(JSON.stringify({ action: "preview", text: ` ${"x".repeat(1_800)}` }))), '{"error":"Give reminder text of 1 to 1800 characters, or leave it out. Nothing was sent."}');
  assert.equal(await runFake(launcher.run('{"confirm":true,"__proto__":null}')), JSON.stringify({ outcome: "queued", channel: "#lfg", message: "The shared Organize a run button is queued for #lfg." }));
  assert.equal(await runFake(funnel.run('{"__proto__":null}')), JSON.stringify({ outcome: "queued", message: "Posting the funnel report in #bot-log." }));
  digest = "def456";
  assert.equal(await runFake(reminder.run(JSON.stringify({ action: "preview", text: exactMax }))), JSON.stringify({ outcome: "queued", message: "The DM preview is queued for the caller. Delivery is not confirmed yet. Its button opens the real form. Submitting saves only the caller's own character plan." }));
  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","confirm":true}`)), JSON.stringify({ outcome: "queued", channel: `<#${TEST_CHANNEL}>`, message: `The profession reminder is queued for <#${TEST_CHANNEL}>.` }));
  assert.deepEqual(trace, [
    "refusal", "member", "key:abc123", "launcher.queue:chat:abc123",
    "refusal", "member", "key:abc123", "funnel.queue:chat:abc123",
    "refusal", "member", "key:def456", `reminder.preview:chat:def456:${JSON.stringify(exactMax)}`,
    "refusal", "member", `reminder.canPost:${TEST_CHANNEL}`, "key:def456", `reminder.post:${TEST_CHANNEL}:chat:def456:"Saved draft."`,
  ]);
  trace.length = 0;

  targetResult = { error: "Missing #lfg." };
  launcherQueueResult = { error: "Queue paused." };
  funnelResult = { posted: false, message: "No channel." };
  canPost = false;
  assert.equal(await runFake(launcher.run("{}")), '{"error":"Missing #lfg. Nothing was posted."}');
  assert.equal(await runFake(launcher.run('{"confirm":true}')), '{"error":"Queue paused. Nothing was posted."}');
  assert.equal(await runFake(funnel.run("{}")), '{"error":"No channel. Nothing was posted."}');
  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","confirm":true}`)), '{"error":"That is not a text channel where you and the bot can post. Read list_channels for a channel id. Nothing was posted."}');
  trace.length = 0;

  leaks = ["zorptastic", "quibblethorp"];
  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","text":"Remind Zorptastic","confirm":true}`)), '{"error":"That is not a text channel where you and the bot can post. Read list_channels for a channel id. Nothing was posted."}');
  assert.deepEqual(trace, ["refusal", "member", `reminder.canPost:${TEST_CHANNEL}`]);
  trace.length = 0;

  canPost = true;
  const expectedPrivacyError = JSON.stringify({ error: "The text has a name or copied text from officer records that you read in this chat. A channel post cannot hold them. Nothing was posted." });

  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","text":"Remind Zorptastic"}`)), expectedPrivacyError);
  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","text":"Remind Quibblethorp","confirm":true}`)), expectedPrivacyError);
  assert.deepEqual(trace, [
    "refusal", "member", `reminder.canPost:${TEST_CHANNEL}`, 'reminder.leaks:"Remind Zorptastic"',
    "refusal", "member", `reminder.canPost:${TEST_CHANNEL}`, 'reminder.leaks:"Remind Quibblethorp"',
  ]);
  trace.length = 0;

  assert.equal(await runFake(reminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","confirm":true}`)), JSON.stringify({ outcome: "queued", channel: `<#${TEST_CHANNEL}>`, message: `The profession reminder is queued for <#${TEST_CHANNEL}>.` }));
  assert.equal(await runFake(reminder.run('{"action":"preview","text":"Remind Zorptastic"}')), JSON.stringify({ outcome: "queued", message: "The DM preview is queued for the caller. Delivery is not confirmed yet. Its button opens the real form. Submitting saves only the caller's own character plan." }));
  assert.deepEqual(trace, [
    "refusal", "member", `reminder.canPost:${TEST_CHANNEL}`, "key:def456", `reminder.post:${TEST_CHANNEL}:chat:def456:"Saved draft."`,
    "refusal", "member", "key:def456", 'reminder.preview:chat:def456:"Remind Zorptastic"',
  ]);
});

test("event-post service faults reject with the original error and eventOfficerTools gates missing bindings before D1", async () => {
  const fault = new Error("D1 unavailable");

  const failing = chatTool(postFunnelReportAction, Context.make(FunnelReport, {
    refusal: () => Effect.promise(async () => { throw fault; }),
    member: () => Effect.succeed(TEST_OFFICER),
    callKey: () => Effect.succeed("unused"),
    queue: () => Effect.succeed({ posted: true, message: "ok" }),
  }));

  assert.equal(await rejection(runFake(failing.run("{}"))), fault);

  const withoutJobs = (effectTools(BASE_EVENT_ENV, eventOfficerTools({ ...BASE_EVENT_ENV, PUBLIC_SITE_ORIGIN: "https://example.test" }, withDiscordGlobalLimit(UNUSED_TRANSPORT, createDiscordGlobalLimit()), { requester: TEST_OFFICER.memberId, requestId: "req-1", now: "2026-01-01T00:00:00.000Z", ledger: new PrivacyLedger() })));

  assert.deepEqual(withoutJobs.map(tool => tool.definition.function.name), ["post_events_launcher", "post_funnel_report", "profession_reminder"]);
  assert.ok(withoutJobs.every(tool => tool.access === undefined));
  const [noJobsLauncher, noJobsFunnel, noJobsReminder] = withoutJobs;

  assert.ok(noJobsLauncher && noJobsFunnel && noJobsReminder);
  assert.equal(await runPure(noJobsLauncher.run('{"confirm":true}')), '{"error":"The events launcher is not set up. Nothing was posted."}');
  assert.equal(await runPure(noJobsFunnel.run("{}")), '{"error":"The funnel report is not set up. Nothing was posted."}');
  assert.equal(await runPure(noJobsReminder.run('{"action":"preview"}')), '{"error":"The profession reminder is not set up. Nothing was sent."}');
  assert.equal(await runPure(noJobsReminder.run(`{"action":"post","channel":"${TEST_CHANNEL}","confirm":true}`)), '{"error":"The profession reminder is not set up. Nothing was posted."}');

  const dbProbe = new Error("reached D1");
  let queries = 0;

  const withoutOrigin = (effectTools({
        prepare: () => {
          queries += 1;
          throw dbProbe;
        },
      }, eventOfficerTools({ ...BASE_EVENT_ENV, JOBS: { send: async () => assert.fail("queue should not receive a send") }, PUBLIC_SITE_ORIGIN: "" }, withDiscordGlobalLimit(UNUSED_TRANSPORT, createDiscordGlobalLimit()), { requester: TEST_OFFICER.memberId, requestId: "req-2", now: "2026-01-01T00:00:00.000Z", ledger: new PrivacyLedger() })));

  const [originLauncher, originFunnel, originReminder] = withoutOrigin;

  assert.ok(originLauncher && originFunnel && originReminder);
  assert.equal(await runPure(originLauncher.run('{"confirm":true}')), '{"error":"The events launcher is not set up. Nothing was posted."}');
  assert.equal(queries, 0);
  assert.equal(await rejection(runPure(originFunnel.run("{}"))), dbProbe);
  assert.equal(await rejection(runPure(originReminder.run('{"action":"preview"}'))), dbProbe);
  assert.equal(queries, 2);
});
