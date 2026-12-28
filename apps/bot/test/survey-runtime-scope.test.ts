import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Exit from "effect/Exit";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { surveyTools } from "../src/agent-surveys.ts";
import { signCommandId } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { handleRequest, type Env } from "../src/index.ts";
import { handleSurveyCommand, prepareSurveyComponent, monthlyDraft, previewCard, runSurveys } from "../src/survey.ts";
import { surveyDmReply } from "../src/survey-dm-reply.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { createInteractionSigner, run, withTestStores, runPrepared, runPure } from "./run-effect.ts";
import { effectToolsIn } from "./bound-tools.ts";

const NOW = "2026-12-13T15:30:00.000Z";

const GM = "100000000000000001";

const M1 = "100000000000000002";

const DM = "300000000000000001";

const FORM_SECRET = "synthetic-form-secret-at-least-32-chars";

function makeEnv(d1: D1Database, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_APPLICATION_ID: "100000000000000099",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002",
    DISCORD_RAID_CHANNEL_ID: "300000000000000002",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
  };
}

test("rejected survey inputs open zero runtimes and valid multi-step paths open one", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at, survey_optin, survey_optout) VALUES (?, 'Boss', 'gm', ?, 1, 0), (?, 'Alpha', 'raider', ?, 1, 0)")
    .run(GM, NOW, M1, NOW);
  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DM, GM, NOW);

  const env = makeEnv(d1);
  const tracker = trackAllStores(t);

  const wrongCmd = handleSurveyCommand({
    id: "c1", actorId: GM, token: "t", channelId: DM, name: "other", path: ["other"], values: new Map(), users: {},
  }, { env, now: NOW });

  assert.equal(Exit.isExit(wrongCmd) && Exit.isSuccess(wrongCmd) && wrongCmd.value === null, true);

  const zeroDb = countD1(d1);
  const signer = await createInteractionSigner();
  const zeroEnv: Env = { ...env, DB: zeroDb, DISCORD_PUBLIC_KEY: signer.publicKey };

  const forgedReq = await signer.sign({
    id: "810000000000000008",
    type: 3,
    application_id: env.DISCORD_APPLICATION_ID,
    guild_id: env.DISCORD_GUILD_ID,
    channel_id: DM,
    token: "t",
    member: { user: { id: GM } },
    data: { custom_id: "tiger-team:command:survey:view:bad:sig" },
  });

  const forged = await zeroDb.measure(() => handleRequest(forgedReq, zeroEnv, { waitUntil() {} }, undefined, fetch, () => new Date(NOW)));

  assert.equal(forged.value.status, 200);
  assert.deepEqual(forged.counts, { statements: 0, batches: 0 });

  const badRefId = await signCommandId("survey", "view", "bad", FORM_SECRET);

  const badRefReq = await signer.sign({
    id: "810000000000000009",
    type: 3,
    application_id: env.DISCORD_APPLICATION_ID,
    guild_id: env.DISCORD_GUILD_ID,
    channel_id: DM,
    token: "t",
    member: { user: { id: GM } },
    data: { custom_id: badRefId },
  });

  const badRef = await zeroDb.measure(() => handleRequest(badRefReq, zeroEnv, { waitUntil() {} }, undefined, fetch, () => new Date(NOW)));

  assert.equal(badRef.value.status, 200);
  assert.deepEqual(badRef.counts, { statements: 0, batches: 0 });

  await withTestStores(zeroEnv, async stores => {
    const [tool] = effectToolsIn(stores, surveyTools(zeroEnv, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester: GM, requestId: "req-1", channelId: DM, now: NOW }));
    assert.ok(tool !== undefined);
    assert.deepEqual((await zeroDb.measure(() => runPure(tool.run(JSON.stringify({ action: "invalid_action" }))))).counts, { statements: 0, batches: 0 });
  });
  tracker.assertAllReleased();
  tracker.reset();

  const missingRef = surveyDmReply(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), {
    message_id: "m1", channel_id: DM, requester_id: GM, request_text: "send it", created_at: NOW, reference_id: null,
  });

  assert.equal(Exit.isExit(missingRef) && Exit.isSuccess(missingRef) && missingRef.value === null, true);

  const unrelated = surveyDmReply(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), {
    message_id: "m1", channel_id: DM, requester_id: GM, request_text: "hello there", created_at: NOW, reference_id: "900000000000000001",
  });

  assert.equal(Exit.isExit(unrelated) && Exit.isSuccess(unrelated) && unrelated.value === null, true);

  const menuReply = await run(env, handleSurveyCommand({
    id: "c4", actorId: GM, token: "t", channelId: DM, name: "survey", path: ["survey"], values: new Map(), users: {},
  }, { env, now: NOW }));

  assert.ok(menuReply !== null);
  tracker.assertAllReleased();
  tracker.reset();

  await withTestStores(zeroEnv, async stores => {
    const [tool] = effectToolsIn(stores, surveyTools(zeroEnv, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), { requester: GM, requestId: "req-1", channelId: DM, now: NOW }));
    assert.ok(tool !== undefined);
    await runPure(tool.run(JSON.stringify({ action: "view" })));
  });
  tracker.assertAllReleased();
  tracker.reset();

  await run(env, runSurveys(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  tracker.assertAllReleased();
});

test("surveyDmReply opens one SurveyStore runtime across GM check and send approval", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at, survey_optin, survey_optout) VALUES (?, 'Boss', 'gm', ?, 1, 0)")
    .run(GM, NOW);
  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DM, GM, NOW);

  const sent: string[] = [];
  const env = makeEnv(d1, sent);
  const draft = await run(d1, monthlyDraft("2026-12", NOW));
  const preview = await run(env, previewCard(env, draft, "", undefined, true));
  const sendButton = preview.components?.[0]?.components?.[0];
  assert.ok(sendButton !== undefined && "custom_id" in sendButton);

  const transport: typeof fetch = async () => Response.json({
    id: "900000000000000001",
    channel_id: DM,
    author: { id: env.DISCORD_APPLICATION_ID },
    components: [{ components: [{ type: 2, custom_id: sendButton.custom_id, disabled: false }] }],
  });

  const tracker = trackAllStores(t);

  const reply = await run(env, surveyDmReply(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    message_id: "m1", channel_id: DM, requester_id: GM, request_text: "send it", created_at: NOW, reference_id: "900000000000000001",
  }));

  assert.match(reply ?? "", /Approved for 1 member/u);
  tracker.assertAllReleased();

  const noBatchEnv: Env = { ...env, DB: { prepare: query => d1.prepare(query) } };
  const draft2 = await run(d1, monthlyDraft("2027-01", "2027-01-05T12:00:00.000Z"));
  const preview2 = await run(env, previewCard(env, draft2, "", undefined, true));
  const sendButton2 = preview2.components?.[0]?.components?.[0];
  assert.ok(sendButton2 !== undefined && "custom_id" in sendButton2 && sendButton2.custom_id !== undefined);
  tracker.reset();

  let err: unknown;

  try {
    await runPrepared(noBatchEnv, prepareSurveyComponent({
      id: "c-nb", type: 3, actorId: GM, token: "t", channelId: DM, customId: sendButton2.custom_id, values: new Map(), selectedValues: [], messageId: null,
    }, { env: noBatchEnv, now: "2027-01-05T12:00:00.000Z" }));
  } catch (error) {
    err = error;
  }

  assert.ok(err instanceof Error);
  assert.equal(Object.getPrototypeOf(err), Error.prototype);
  assert.equal(err.message, "D1 batch is required for surveys");
  tracker.assertAllReleased();
});

test("worker.scheduled with due expired survey shares the single tick runtime", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const old = "2026-12-01T12:00:00.000Z";
  at.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Boss', 'gm', ?)").run(GM, old);
  at.database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, audience, state, version, created_by, created_at, updated_at, sent_at, expires_at) VALUES ('s1111111', 'on_demand', '2026-12', 'Check', ?, 'all', 'open', 2, ?, ?, ?, ?, ?)")
    .run(JSON.stringify([{ kind: "rating", text: "Good?" }]), GM, old, old, old, "2026-12-10T00:00:00.000Z");

  const env: Env = {
    ...makeEnv(at.env.DB),
    ...at.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    JOBS: { async send() {} },
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, env);

  assert.equal(at.database.prepare("SELECT state FROM survey_campaigns WHERE id = 's1111111'").get()?.["state"], "closed");
  tracker.assertAllReleased();
});
