import { workerEnv } from "./scheduled-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { audience, handleBountyCommand, prepareBountyComponent, runBountyBoard } from "../src/bounty-board.ts";
import { renderRun, renderRunDm } from "../src/bounty-messages.ts";
import { createInteractionSigner, run, runInOpenLayer, runInOpenRuntime, runWithStores } from "./run-effect.ts";
import { signCommandId } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { BountyStore } from "../src/stores/bounty-store.ts";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MembershipStore } from "../src/stores/membership-store.ts";
import { runSurveys } from "../src/survey.ts";
import { publishSurveyResults, syncBountyForum } from "../src/survey-forum.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-13T15:30:00.000Z";

const OLD = "2025-01-01T00:00:00.000Z";

const OFFICER = "100000000000000001";

const M1 = "100000000000000002";

const M2 = "100000000000000003";

const TANK1 = "100000000000000004";

const TANK2 = "100000000000000005";

const GUILD_ID = "200000000000000001";

const LFG_CHANNEL_ID = "300000000000000001";

const FORUM_ID = "300000000000000009";

const BOT_ID = "100000000000000099";

const FORM_SECRET = "synthetic-form-secret-at-least-32-chars";

function makeEnv(d1: D1Database, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000002",
    DISCORD_RAID_CHANNEL_ID: "300000000000000002",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000002",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_LFG_CHANNEL_ID: LFG_CHANNEL_ID,
  };
}

function makeForumTransport(threadName: string, threadId: string, botId = BOT_ID): typeof fetch {
  return async input => {
    const url = String(input);

    if (url.endsWith("/users/@me")) return Response.json({ id: botId });

    if (url.endsWith(`/channels/${FORUM_ID}`)) {
      return Response.json({
        id: FORUM_ID,
        guild_id: GUILD_ID,
        type: 15,
        flags: 0,
        permission_overwrites: [{ id: GUILD_ID, type: 0, allow: "0", deny: "1024" }],
      });
    }

    if (url.endsWith(`/channels/${FORUM_ID}/threads`)) {
      return Response.json({
        id: threadId,
        guild_id: GUILD_ID,
        parent_id: FORUM_ID,
        owner_id: botId,
        name: threadName,
        type: 11,
        thread_metadata: { archived: false, locked: false, archive_timestamp: NOW },
      });
    }

    return Response.json({});
  };
}

test("rejected bounty and survey-forum inputs open zero runtimes and valid flows open one", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Officer', 'officer', ?), (?, 'Alpha', 'trial', ?), (?, 'Bravo', 'trial', ?), (?, 'ShieldOne', 'raider', ?), (?, 'ShieldTwo', 'raider', ?)")
    .run(OFFICER, OLD, M1, NOW, M2, NOW, TANK1, OLD, TANK2, OLD);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Shield', 'One', 'Warrior', 'Protection', 'tank', 1), (2, ?, 'Shield', 'Two', 'Warrior', 'Protection', 'tank', 1)")
    .run(TANK1, TANK2);

  const env = makeEnv(d1);
  const tracker = trackAllStores(t);

  const assertZeroOpens = (label: string) => {
    assert.equal(tracker.opens, 0, `${label}: expected 0 opens, got ${tracker.opens}`);
    assert.equal(tracker.totalCalls(), 0, `${label}: expected 0 layer calls, got ${tracker.totalCalls()}`);
    assert.equal(tracker.runtimes.size, 0);
    tracker.assertAllReleased();
    tracker.reset();
  };

  const wrongCmd = handleBountyCommand({
    id: "c1", actorId: OFFICER, token: "t", channelId: LFG_CHANNEL_ID, name: "other", path: ["other"], values: new Map(), users: {},
  }, { env, now: NOW });

  assert.equal(Exit.isExit(wrongCmd) && Exit.isSuccess(wrongCmd) && wrongCmd.value === null, true);
  assertZeroOpens("handleBountyCommand wrong command");

  const deniedCounted = countD1(d1);
  const signer = await createInteractionSigner();
  const signedEnv: Env = { ...env, DB: deniedCounted, DISCORD_PUBLIC_KEY: signer.publicKey };
  const patches: string[] = [];

  const interactionTransport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (init?.method === "PATCH" && url.includes("/webhooks/")) {
      patches.push(String(init.body));

      return Response.json({});
    }

    return Response.json({});
  };

  const runSlash = async (id: string, actorId: string) => {
    const pending: Promise<void>[] = [];

    const req = await signer.sign({
      id,
      type: 2,
      application_id: BOT_ID,
      guild_id: GUILD_ID,
      channel_id: LFG_CHANNEL_ID,
      token: "t",
      member: { user: { id: actorId } },
      data: {
        name: "officer",
        options: [{ name: "members", type: 2, options: [{ name: "bounty-board", type: 1, options: [] }] }],
      },
    });

    const res = await handleRequest(req, signedEnv, { waitUntil(task) { pending.push(task); } }, undefined, interactionTransport, () => new Date(NOW));
    await Promise.all(pending);

    return res;
  };

  const denied = await deniedCounted.measure(() => runSlash("810000000000000002", M1));

  assert.equal(denied.value.status, 200);
  tracker.assertAllReleased();
  tracker.reset();

  const forgedCounted = countD1(d1);
  const forgedEnv: Env = { ...env, DB: forgedCounted, DISCORD_PUBLIC_KEY: signer.publicKey };

  const forgedRequest = await signer.sign({
    id: "810000000000000007",
    type: 3,
    application_id: BOT_ID,
    guild_id: GUILD_ID,
    channel_id: LFG_CHANNEL_ID,
    token: "t",
    member: { user: { id: M1 } },
    data: { custom_id: "tiger-team:command:bounty:status:me:bad" },
  });

  const forged = await forgedCounted.measure(() => handleRequest(forgedRequest, forgedEnv, { waitUntil() {} }, undefined, fetch, () => new Date(NOW)));

  assert.equal(forged.value.status, 200);
  assert.deepEqual(forged.counts, { statements: 0, batches: 0 });
  assertZeroOpens("handleBountyComponent forged customId");

  const otherScopeId = await signCommandId("survey", "status", "me", FORM_SECRET);

  const otherScope = await prepareBountyComponent({
    id: "c4", type: 3, actorId: M1, token: "t", channelId: LFG_CHANNEL_ID, customId: otherScopeId, values: new Map(), selectedValues: [], messageId: null,
  }, { env, now: NOW, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()) });

  assert.equal(Exit.isExit(otherScope) && Exit.isSuccess(otherScope) && otherScope.value === null, true);
  assertZeroOpens("handleBountyComponent wrong scope");

  const forumCounted = countD1(d1);
  const unconfiguredBounty = syncBountyForum({ ...env, DISCORD_SURVEY_RESULTS_FORUM_ID: undefined }, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), NOW);
  assert.equal(Exit.isExit(unconfiguredBounty), true, "syncBountyForum unconfigured");
  assert.deepEqual((await forumCounted.measure(() => run(forumCounted, unconfiguredBounty))).counts, { statements: 0, batches: 0 }, "syncBountyForum unconfigured");
  tracker.assertAllReleased();
  tracker.reset();

  const unconfiguredSurvey = publishSurveyResults({ ...env, DISCORD_SURVEY_RESULTS_FORUM_ID: undefined }, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), NOW, "s1", "Pulse", ["Page 1"]);
  assert.equal(Exit.isExit(unconfiguredSurvey), true, "publishSurveyResults unconfigured");
  const unconfiguredSurveyResult = await forumCounted.measure(() => run(forumCounted, unconfiguredSurvey));
  assert.equal(unconfiguredSurveyResult.value, false);
  assert.deepEqual(unconfiguredSurveyResult.counts, { statements: 0, batches: 0 }, "publishSurveyResults unconfigured");
  tracker.assertAllReleased();
  tracker.reset();

  const forumEnv: Env = { ...env, DISCORD_SURVEY_RESULTS_FORUM_ID: FORUM_ID };

  const badIdSurvey = publishSurveyResults(forumEnv, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), NOW, "bad id!", "Pulse", ["Page 1"]);
  assert.equal(Exit.isExit(badIdSurvey), true, "publishSurveyResults invalid id");
  forumCounted.reset();
  await assert.rejects(run(forumCounted, badIdSurvey));
  assert.deepEqual(forumCounted.counts(), { statements: 0, batches: 0 }, "publishSurveyResults invalid id");
  tracker.assertAllReleased();
  tracker.reset();

  const emptyPagesSurvey = publishSurveyResults(forumEnv, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), NOW, "s1", "Pulse", []);
  assert.equal(Exit.isExit(emptyPagesSurvey), true, "publishSurveyResults empty pages");
  forumCounted.reset();
  await assert.rejects(run(forumCounted, emptyPagesSurvey));
  assert.deepEqual(forumCounted.counts(), { statements: 0, batches: 0 }, "publishSurveyResults empty pages");
  tracker.assertAllReleased();
  tracker.reset();

  const badGuildSurvey = publishSurveyResults({ ...forumEnv, DISCORD_GUILD_ID: "not-a-snowflake" }, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), NOW, "s1", "Pulse", ["Page 1"]);
  assert.equal(Exit.isExit(badGuildSurvey), true, "publishSurveyResults invalid guild id");
  forumCounted.reset();
  await assert.rejects(run(forumCounted, badGuildSurvey));
  assert.deepEqual(forumCounted.counts(), { statements: 0, batches: 0 }, "publishSurveyResults invalid guild id");
  tracker.assertAllReleased();
  tracker.reset();

  const audienceCounted = countD1(d1);
  const audienceRun = await runInOpenRuntime(audienceCounted, tracker, stores => audienceCounted.measure(() => runWithStores(stores, audience(NOW))));
  assert.equal(audienceRun.value.length, 2);
  assert.ok(audienceRun.counts.statements > 0);
  tracker.reset();

  const preview = await deniedCounted.measure(() => runSlash("810000000000000005", OFFICER));

  assert.equal(preview.value.status, 200);
  assert.ok(preview.counts.statements > 0);
  assert.equal(tracker.bounty.calls, 1);
  assert.equal(tracker.membership.calls, 1);
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  const saveId = await signCommandId("bounty", "save", "form", FORM_SECRET);

  const submitSaveModal = async (id: string, actorId: string, character: string) => {
    const pending: Promise<void>[] = [];

    const req = await signer.sign({
      id,
      type: 5,
      application_id: BOT_ID,
      guild_id: GUILD_ID,
      channel_id: LFG_CHANNEL_ID,
      token: "t",
      member: { user: { id: actorId } },
      data: {
        custom_id: saveId,
        components: [
          { type: 1, components: [{ type: 4, custom_id: "character", value: character }] },
          { type: 1, components: [{ type: 4, custom_id: "goal_one", value: "BRD Hand of Justice" }] },
        ],
      },
    });

    const res = await handleRequest(req, signedEnv, { waitUntil(task) { pending.push(task); } }, undefined, interactionTransport, () => new Date(NOW));
    await Promise.all(pending);

    return res;
  };

  assert.equal((await submitSaveModal("810000000000000006", M1, "HeroA")).status, 200);
  assert.equal(tracker.bounty.calls, 1);
  assert.equal(tracker.jobs.calls, 1);
  assert.equal(tracker.membership.calls, 1);
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  assert.equal((await submitSaveModal("810000000000000008", M2, "HeroB")).status, 200);
  assert.equal(tracker.bounty.calls, 1);
  assert.equal(tracker.jobs.calls, 1);
  assert.equal(tracker.membership.calls, 1);
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  const runId = database.prepare("SELECT id FROM bounty_runs LIMIT 1").get()?.["id"];
  assert.ok(Predicate.isString(runId));

  const renderCounted = countD1(d1);
  const rendered = await runInOpenRuntime(renderCounted, tracker, stores => renderCounted.measure(() => runWithStores(stores, renderRun(env, runId))));
  assert.ok(rendered.value !== null);
  tracker.reset();

  const renderedDm = await runInOpenRuntime(renderCounted, tracker, stores => renderCounted.measure(() => runWithStores(stores, renderRunDm(env, runId, M1, "Lead"))));
  assert.ok(renderedDm.value !== null);
  tracker.reset();

  const tankId = await signCommandId("bounty", "tank", runId, FORM_SECRET);

  const [firstClaim, secondClaim] = await runInOpenLayer(
    Layer.mergeAll(BountyStore.layer(d1), JobsStore.layer(d1), MembershipStore.layer(d1)),
    tracker,
    async stores => {
      const first = await runWithStores(stores, await prepareBountyComponent({
        id: "c8", type: 3, actorId: TANK1, token: "t", channelId: LFG_CHANNEL_ID, customId: tankId, values: new Map(), selectedValues: [], messageId: null,
      }, { env, now: NOW, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()) }));

      const second = await runWithStores(stores, await prepareBountyComponent({
        id: "c9", type: 3, actorId: TANK2, token: "t", channelId: LFG_CHANNEL_ID, customId: tankId, values: new Map(), selectedValues: [], messageId: null,
      }, { env, now: NOW, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()) }));

      return [first, second] as const;
    },
  );

  const firstText = await firstClaim?.text() ?? "";
  const secondText = await secondClaim?.text() ?? "";
  assert.match(firstText, /You have the tank spot/u);
  assert.match(secondText, /The tank spot is taken\./u);
  assert.equal(tracker.totalCalls(), 3);
  tracker.reset();

  await runInOpenRuntime(env, tracker, stores => runWithStores(stores, runBountyBoard(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))));
  tracker.reset();

  await runInOpenRuntime(forumEnv, tracker, stores => runWithStores(stores, syncBountyForum(forumEnv, withDiscordGlobalLimit(makeForumTransport("Bounty Board", "800000000000000001"), createDiscordGlobalLimit()), NOW)));
  tracker.reset();

  database.prepare("INSERT INTO survey_campaigns (id, kind, period, title, questions, audience, state, version, created_by, created_at, updated_at, sent_at, expires_at, closed_at) VALUES ('s2222222', 'on_demand', '2026-12', 'Pulse', ?, 'all', 'closed', 2, ?, ?, ?, ?, ?, ?)")
    .run(JSON.stringify([{ kind: "rating", text: "Good?" }]), OFFICER, NOW, NOW, NOW, NOW, NOW);

  await runInOpenRuntime(forumEnv, tracker, stores => runWithStores(stores, runSurveys(forumEnv, NOW, withDiscordGlobalLimit(makeForumTransport("Pulse · survey:s2222222", "800000000000000002"), createDiscordGlobalLimit()))));
  assert.ok(database.prepare("SELECT results_delivered_at FROM survey_campaigns WHERE id = 's2222222'").get()?.["results_delivered_at"] !== null);
});

test("consumeJobs shares one runtime for bounty-run jobs and syncBountyForum preserves plain Error without batch", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'trial', ?), (?, 'Bravo', 'trial', ?)")
    .run(M1, NOW, M2, NOW);
  database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES (?, 1, 'brd hand of justice', 'BRD', ?), (?, 1, 'brd hand of justice', 'BRD', ?)")
    .run(M1, NOW, M2, NOW);
  database.prepare("INSERT INTO bounty_runs (id, need_key, label, channel_id, created_at, updated_at) VALUES ('run000000010', 'brd hand of justice', 'BRD', ?, ?, ?)")
    .run(LFG_CHANNEL_ID, NOW, NOW);
  database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run000000010', ?, 'recruit', 'brd hand of justice', ?), ('run000000010', ?, 'recruit', 'brd hand of justice', ?)")
    .run(M1, NOW, M2, NOW);

  await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "raid-command" }, {
      id: "bounty-run:run000000010",
      kind: "raid_command_post",
      job_key: "bounty-run:run000000010",
      payload: JSON.stringify({ channel_id: LFG_CHANNEL_ID, message: { content: "placeholder" } }),
      now: NOW,
    })));

  const env = makeEnv(d1);
  const tracker = trackAllStores(t);
  let acked = 0;

  const postTransport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith(`/channels/${LFG_CHANNEL_ID}/messages`) && init?.method === "POST") {
      return Response.json({ id: "700000000000000001" });
    }

    return Response.json([]);
  };

  await consumeJobs({
    messages: [{ body: { id: "bounty-run:run000000010" }, ack() { acked += 1; }, retry() {} }],
  }, env, postTransport);

  assert.equal(acked, 1);
  assert.equal(tracker.jobs.calls, 1);
  assert.equal(tracker.bounty.calls, 1);
  assert.equal(tracker.maxCalls(), 1);
  tracker.assertAllReleased();
  tracker.reset();

  database.prepare("INSERT INTO survey_forum_threads (key, forum_id, thread_id, create_started) VALUES ('bounty', ?, '800000000000000099', 1)").run(FORUM_ID);
  const noBatchEnv: Env = { ...env, DISCORD_SURVEY_RESULTS_FORUM_ID: FORUM_ID, DB: { prepare: query => d1.prepare(query) } };

  const missingThreadTransport: typeof fetch = async input => {
    if (String(input).endsWith("/channels/800000000000000099")) {
      return Response.json({ code: 10003, message: "Unknown Channel" }, { status: 404 });
    }

    return Response.json({});
  };

  let forumErr: unknown;

  await runInOpenRuntime(noBatchEnv, tracker, async stores => {
    try {
      await runWithStores(stores, syncBountyForum(noBatchEnv, withDiscordGlobalLimit(missingThreadTransport, createDiscordGlobalLimit()), NOW));
    } catch (error) {
      forumErr = error;
    }
  });

  assert.ok(forumErr instanceof Error);
  assert.equal(Object.getPrototypeOf(forumErr), Error.prototype);
  assert.equal(forumErr.message, "Board recovery requires a D1 batch");
  tracker.reset();

  const warnMock = t.mock.method(console, "warn", () => {});
  database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, M1);
  await runInOpenRuntime({ prepare: query => d1.prepare(query) }, tracker, stores => runWithStores(stores, runBountyBoard({ ...env }, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))));
  const warningLines = warnMock.mock.calls.map(call => String(call.arguments[0] ?? ""));
  assert.ok(warningLines.includes(JSON.stringify({ event: "bounty_board", outcome: "step_failed", error: "unknown" })));
  assert.ok(warningLines.every(line => !line.includes("D1 batch is required for the Bounty Board")));
});

test("worker.scheduled with due bounty work shares the single tick runtime", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  at.database.prepare("INSERT INTO members (id, display_name, rank, joined_at, left_at) VALUES (?, 'Alpha', 'trial', ?, ?), (?, 'Bravo', 'trial', ?, NULL)")
    .run(M1, OLD, NOW, M2, OLD);
  at.database.prepare("INSERT INTO bounty_needs (member_id, slot, need_key, label, updated_at) VALUES (?, 1, 'brd hand of justice', 'BRD', ?), (?, 1, 'brd hand of justice', 'BRD', ?)")
    .run(M1, OLD, M2, OLD);
  at.database.prepare("INSERT INTO bounty_runs (id, need_key, label, channel_id, created_at, updated_at) VALUES ('run000000020', 'brd hand of justice', 'BRD', ?, ?, ?)")
    .run(LFG_CHANNEL_ID, OLD, OLD);
  at.database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES ('run000000020', ?, 'recruit', 'brd hand of justice', ?), ('run000000020', ?, 'recruit', 'brd hand of justice', ?)")
    .run(M1, OLD, M2, OLD);

  const env: Env = {
    ...makeEnv(at.env.DB),
    ...at.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_SURVEY_RESULTS_FORUM_ID: FORUM_ID,
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    JOBS: { async send() {} },
  };

  const forumHandler = makeForumTransport("Bounty Board", "800000000000000020", "100000000000000001");

  const combinedTransport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes(`/channels/${FORUM_ID}`)) return forumHandler(input, init);

    return at.transport(input, init);
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: combinedTransport } });
  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: Date.parse(NOW) }, env);

  const [tickRuntime] = tracker.tick.runtimes;
  assert.ok(tickRuntime);
  assert.equal(tracker.tick.calls, 1);
  assert.equal(tracker.bounty.calls, 1);
  assert.equal(tracker.bounty.runtimes.has(tickRuntime), true);
  assert.equal(tracker.surveyForum.calls, 1);
  assert.equal(tracker.surveyForum.runtimes.has(tickRuntime), true);
  assert.equal(at.database.prepare("SELECT state FROM bounty_runs WHERE id = 'run000000020'").get()?.["state"], "cancelled");
  tracker.assertAllReleased();
});
