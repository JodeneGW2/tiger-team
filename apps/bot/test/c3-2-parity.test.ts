import assert from "node:assert/strict";
import { test } from "node:test";
import { failingD1 } from "./d1-fault-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { makeBossStrategy, type StrategyBody } from "@tiger/core/boss-strategy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { processStrategyEdits } from "../src/addon-strategy-edits.ts";
import { bossStrategyTools } from "../src/agent-boss-strategy.ts";
import { retryEventRepeatCreate, runEventCreate } from "../src/events-create-action.ts";
import { decodeEventInput, roleOptions, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace } from "../src/events-object.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { INSTALL_ONE, openFixture, RAID_START, UPLOAD } from "./core/addon-fixture.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import { run, runPreparedAddon, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-05T18:00:00.000Z";

const FORUM = "840000000000000001";

const THREAD = "820000000000000001";

const DM_CHANNEL = "820000000000000099";

const GUILD = "830000000000000001";

const CHANNEL = "300000000000000001";

const LEAD = "500000000000000001";

const MEMBER = "400000000000000001";

const BOT = "100000000000000001";

const SECRET = "synthetic-secret-with-at-least-32-chars";

const STRATEGY_BODY: StrategyBody = {
  summary: "Kill adds first.",
  phases: [{ name: "Phase 1", lines: ["{skull} tanks the boss."] }],
  cooldowns: [{ when: "Pull", player: "Brindle", ability: "Heroism" }],
  pull_check: { buffs: ["Fortitude"], consumables: [], resistances: [{ school: "fire", min: 120 }], min_durability_pct: 80 },
};

const EDIT_TEXT = "SUMMARY: Kill the adds, then the boss.\n## Phase 1\n- {skull} tanks the boss.\nCD: Pull | Brindle | Heroism";

const decodeToolReply = Schema.decodeUnknownSync(looseStruct({ error: Schema.optional(Schema.String) }));

function makeEventObjects(state: { failThird: boolean; createCalls: number }): EventNamespace {
  const saved = new Map<string, GuildEvent>();

  return {
    getByName: id => ({
      read: async () => saved.get(id) ?? null,
      create: async (cid: string, input: EventInput, creatorId: string, now: string, seriesId?: string) => {
        state.createCalls += 1;

        if (state.failThird && state.createCalls === 3) throw new Error("synthetic-fail");

        const next: GuildEvent = seriesId === undefined
          ? { ...input, id: cid, creatorId, createdAt: now, updatedAt: now, version: 1, attendees: [] }
          : { ...input, id: cid, creatorId, createdAt: now, updatedAt: now, version: 1, attendees: [], seriesId };

        saved.set(cid, next);

        return { event: next };
      },
      peekCreate: async () => {
        const found = saved.get(id);

        return found === undefined ? null : { event: found };
      },
      signup: async () => ({ error: "Event not found.", status: 404 }),
      edit: async () => ({ error: "Event not found.", status: 404 }),
      transition: async () => ({ error: "Event not found.", status: 404 }),
      wake: async () => undefined,
    }),
  };
}

function makeEventTransport(): typeof fetch {
  const perms = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n));

  return async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname === "/api/v10/users/@me") return Response.json({ id: BOT });

    if (url.pathname === `/api/v10/guilds/${GUILD}/members/${BOT}`) return Response.json({ user: { id: BOT, username: "Bot" }, roles: [] });

    if (url.pathname === `/api/v10/guilds/${GUILD}/members/${MEMBER}`) return Response.json({ user: { id: MEMBER, username: "Member" }, roles: [] });

    if (url.pathname === `/api/v10/guilds/${GUILD}`) return Response.json({ owner_id: MEMBER });

    if (url.pathname.endsWith("/roles")) return Response.json([{ id: GUILD, permissions: perms }]);

    if (url.pathname.endsWith("/channels")) return Response.json([{ id: CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] }]);

    return new Response(null, { status: 404 });
  };
}

test("C3-2 addon-strategy-edits paths run", async t => {
  const fixture = await openFixture();

  t.after(() => { fixture.database.close(); });
  const { d1 } = fixture;
  let seq = 0;

  const transport: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") return Response.json([]);
    seq += 1;

    return Response.json({ id: `92000000000000${String(seq).padStart(4, "0")}` });
  };

  const env = { DB: d1, JOBS: { async send() {} }, DISCORD_BOT_TOKEN: "token", DISCORD_APPLICATION_ID: "700000000000000001", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET };

  await run(fixture.d1, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: FORUM }, "gm", NOW)));
  fixture.database.prepare("UPDATE members SET duties = '[\"raid_lead\"]' WHERE id = 'officer'").run();
  const made = makeBossStrategy("Kael'thas", STRATEGY_BODY);

  assert.equal(made.ok, true);
  const draft = await run(fixture.d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: made.strategy, threadId: THREAD, draftedBy: "gm", now: NOW })));

  await run(fixture.d1, Effect.flatMap(StrategyStore, store => store.confirm(draft.id, "gm", NOW, draft.strategy)));
  const device = await fixture.device("officer");

  await run(d1, processStrategyEdits(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), device, UPLOAD));

  await fixture.data.storeEvents(device, INSTALL_ONE, [{ seq: 1, kind: "strategy_edit", at: RAID_START + 1, night: "wednesday", boss_key: "kael'thas", strategy_id: draft.id, text: EDIT_TEXT }], UPLOAD);
  await run(d1, processStrategyEdits(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), device, UPLOAD));

  const standin = await fixture.device("standin");

  await fixture.data.storeEvents(standin, "install-standin-0123456", [{ seq: 1, kind: "strategy_edit", at: RAID_START + 2, night: "wednesday", boss_key: "kael'thas", strategy_id: draft.id, text: EDIT_TEXT }], UPLOAD);
  await run(d1, processStrategyEdits(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), standin, UPLOAD));

  await fixture.data.storeEvents(device, INSTALL_ONE, [{ seq: 2, kind: "strategy_edit", at: RAID_START + 3, night: "wednesday", boss_key: "kael'thas", strategy_id: draft.id, text: "## Phase\n- a\nRESIST: holy 5" }], UPLOAD);
  await run(d1, processStrategyEdits(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), device, UPLOAD));

  const issued = await fixture.data.issueLinkCode("officer", UPLOAD);

  assert.equal(issued.outcome, "ok");
  const linked = await fixture.data.redeemLinkCode(issued.code, "PC", UPLOAD);

  assert.equal(linked.outcome, "ok");

  const request = new Request("https://tigerteam.gg/api/addon/sync", {
    method: "POST",
    body: JSON.stringify({ install_id: "install-linked-01234567", events: [{ seq: 1, kind: "strategy_edit", at: RAID_START + 4, night: "wednesday", boss_key: "kael'thas", strategy_id: draft.id, text: `${EDIT_TEXT}\n- extra` }] }),
    headers: { "content-type": "application/json", authorization: `Bearer ${linked.token}`, "CF-Connecting-IP": "203.0.113.7" },
  });

  const synced = await runPreparedAddon(env, prepareAddonRequest(request, env, UPLOAD, undefined, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.equal(synced?.status, 200);
});

test("C3-2 agent-boss-strategy paths run", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => { database.close(); });

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Lead', 'officer', '[\"raid_lead\"]', '2026-01-01T00:00:00Z')").run(LEAD);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Brindle', 'Oak', 'shaman', 'Restoration', 'healer', 1)").run(LEAD);
  let seq = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (url.hostname.includes("wowhead")) return Response.json({ results: [] });

    if (url.pathname === `/api/v10/channels/${FORUM}`) return Response.json({ id: FORUM, guild_id: GUILD, type: 15 });

    if (url.pathname === `/api/v10/channels/${THREAD}`) return Response.json({ id: THREAD, guild_id: GUILD, parent_id: FORUM, type: 11, name: "Boss" });

    if (method === "GET" && url.pathname.endsWith("/messages")) {
      return Response.json([{ id: "900000000000000001", timestamp: NOW, content: "Plan text", author: { id: LEAD, username: "Lead" } }]);
    }

    if (method === "POST" && url.pathname.endsWith("/messages")) {
      seq += 1;

      return Response.json({ id: `93000000000000${String(seq).padStart(4, "0")}` });
    }

    if (url.pathname.endsWith("/roles")) return Response.json([{ id: GUILD, permissions: String(1n << 10n) }]);

    if (url.pathname.endsWith("/channels")) return Response.json([{ id: FORUM, guild_id: GUILD, type: 15, permission_overwrites: [] }]);

    if (url.pathname === `/api/v10/guilds/${GUILD}`) return Response.json({ id: GUILD, owner_id: LEAD });

    return new Response("{}", { status: 404 });
  };

  const env = { DISCORD_BOT_TOKEN: "token", DISCORD_APPLICATION_ID: "700000000000000001", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET };

  const tools = effectTools(d1, bossStrategyTools(
    env,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    { requester: LEAD, requestId: "700000000000000100", channelId: DM_CHANNEL, now: NOW, dm: true },
  ));

  const inPost = effectTools(d1, bossStrategyTools(
    env,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    { requester: LEAD, requestId: "700000000000000101", channelId: THREAD, now: NOW, dm: false },
  ));

  const byName = (name: string) => {
    const found = tools.find(entry => entry.definition.function.name === name);

    assert.ok(found, name);

    return found;
  };

  const setup = await runPure(byName("set_boss_strategy_setup").run(JSON.stringify({ forumId: FORUM })));

  assert.equal(decodeToolReply(JSON.parse(setup)).error, undefined);

  const read = await runPure(byName("read_strategy_post").run(JSON.stringify({ thread: THREAD })));

  assert.equal(decodeToolReply(JSON.parse(read)).error, undefined);

  const draftContent = { summary: "Stack.", phases: [{ name: "P1", lines: ["Hold."] }], cooldowns: [], pull_check: { buffs: [], consumables: [], resistances: [] } };
  const draft = await runPure(byName("draft_boss_strategy").run(JSON.stringify({ boss: "Attumen", content: draftContent, thread: THREAD })));

  assert.equal(decodeToolReply(JSON.parse(draft)).error, undefined);
  const inThePost = inPost.find(entry => entry.definition.function.name === "draft_boss_strategy");
  assert.ok(inThePost);
  const ordinary = await runPure(inThePost.run(JSON.stringify({ boss: "Moroes", content: draftContent })));

  assert.equal(decodeToolReply(JSON.parse(ordinary)).error, undefined, "a draft inside the post needs no thread");
});

test("C3-2 events-create-action paths run", async t => {
  const { database, d1 } = openMigratedDatabase();

  t.after(() => { database.close(); });
  setEventLeaseClock(database, () => Date.parse(NOW));
  const counted = countD1(d1);

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'gm', ?)").run(MEMBER, NOW);
  const state = { failThird: false, createCalls: 0 };
  const objects = makeEventObjects(state);
  const transport = makeEventTransport();
  const env = { DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, DISCORD_RAID_SIGNUPS_CHANNEL_ID: CHANNEL, EVENT_OBJECT: objects };
  const actor = { memberId: MEMBER, displayName: "Member", roles: [], canManage: true, isOwner: true };
  const channels = [{ id: CHANNEL, name: "events", canManageThreads: true }];

  const baseInput = {
    title: "Dungeon",
    description: "Synthetic",
    startsAt: "2027-01-10T02:00:00.000Z",
    endsAt: "2027-01-10T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published" as const,
    options: [{ id: "yes", label: "Yes", capacity: null }],
  };

  const single = await counted.measure(() => run(counted, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, channels, input: decodeEventInput(baseInput), key: "single-1", source: "website", now: NOW, requireOfficer: true,
  })));

  assert.equal(single.value.kind, "applied");
  assert.deepEqual(single.counts, { statements: 0, batches: 0 });

  const repeat = await run(counted, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, channels, input: decodeEventInput({ ...baseInput, repeat: { frequency: "weekly", interval: 1, count: 3 } }), key: "repeat-1", source: "website", now: NOW, requireOfficer: true,
  }));

  assert.equal(repeat.kind, "applied");

  const weeklyInput = decodeEventInput({
    kind: "raid",
    title: "Weekly",
    description: "Synthetic",
    startsAt: "2027-01-10T02:00:00.000Z",
    endsAt: "2027-01-10T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
    createThread: true,
    reminderMinutes: [30],
    optional: false,
  });

  const weekly = await run(counted, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, channels, input: weeklyInput, key: "weekly-1", source: "website", now: NOW, requireOfficer: false, weekly: { until: "2027-02-01" },
  }));

  assert.equal(weekly.kind, "applied");

  const weeklyRecovery = await run(counted, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, channels, input: weeklyInput, key: "weekly-1", source: "website", now: "2027-01-10T03:00:00.000Z", requireOfficer: false, weekly: { until: "2027-02-01" },
  }));

  assert.equal(weeklyRecovery.kind, "applied");

  state.createCalls = 0;
  state.failThird = true;

  const partial = await run(counted, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, channels, input: decodeEventInput({ ...baseInput, repeat: { frequency: "weekly", interval: 1, count: 3 } }), key: "repeat-partial-1", source: "website", now: NOW, requireOfficer: true,
  }));

  assert.equal(partial.kind, "partial_commit");

  state.failThird = false;
  const batchId = partial.decision.firstEventId;

  const resumed = await run(counted, retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, batchId, source: "website", now: NOW,
  }));

  assert.equal(resumed.kind, "applied");

  const completed = await run(counted, retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, batchId, source: "website", now: NOW,
  }));

  assert.equal(completed.kind, "already_completed");

  const badRetry = await counted.measure(() => run(counted, retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, batchId: "bad", source: "website", now: NOW,
  })));

  assert.equal(badRetry.value.kind, "refused");
  assert.deepEqual(badRetry.counts, { statements: 0, batches: 0 });

  const invalid = await counted.measure(() => run(counted, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, verifiedMember: actor, channels, input: decodeEventInput(baseInput), key: "   ", source: "website", now: NOW, requireOfficer: true,
  })));

  assert.equal(invalid.value.kind, "invalid");
  assert.deepEqual(invalid.counts, { statements: 0, batches: 0 });

  const unverified = await run(counted, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER, channels, input: decodeEventInput(baseInput), key: "unverified-1", source: "website", now: NOW, requireOfficer: true,
  }));

  assert.equal(unverified.kind, "applied");
});

test("C3-2 failing paths and settled Exit guards stay unchanged", async t => {
  const logged: string[] = [];

  t.mock.method(console, "error", (line: string) => { logged.push(line); });
  const { database, d1 } = openMigratedDatabase();

  t.after(() => { database.close(); });
  const transport = makeEventTransport();

  await run(d1, processStrategyEdits({ DISCORD_BOT_TOKEN: "token", DISCORD_APPLICATION_ID: "700000000000000001", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { id: "dev1", memberId: LEAD }, "not-an-iso"));
  assert.equal(logged.length, 1);
  assert.equal(logged[0], JSON.stringify({ event: "strategy_edit", outcome: "failure", error: "unknown" }));

  logged.length = 0;
  const dbFault = new Error("synthetic-d1-down");

  await run(failingD1(() => dbFault), processStrategyEdits({ DISCORD_BOT_TOKEN: "token", DISCORD_APPLICATION_ID: "700000000000000001", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { id: "dev1", memberId: LEAD }, NOW));
  assert.equal(logged.length, 1);
  assert.equal(logged[0], JSON.stringify({ event: "strategy_edit", outcome: "failure", error: "unknown" }));

  const actor = { memberId: MEMBER, displayName: "Member", roles: [], canManage: true, isOwner: true };
  const objects = makeEventObjects({ failThird: false, createCalls: 0 });
  const env = { DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, EVENT_OBJECT: objects };

  const invalidCreate = runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
    memberId: MEMBER,
    verifiedMember: actor,
    input: decodeEventInput({
      title: "Dungeon",
      description: "Synthetic",
      startsAt: "2027-01-10T02:00:00.000Z",
      endsAt: "2027-01-10T04:00:00.000Z",
      timeZone: "America/Chicago",
      channelId: CHANNEL,
      status: "published",
      options: [{ id: "yes", label: "Yes", capacity: null }],
    }),
    key: "   ",
    source: "website",
    now: NOW,
    requireOfficer: true,
  });

  assert.equal(Exit.isExit(invalidCreate) && Exit.isSuccess(invalidCreate) && Predicate.hasProperty(invalidCreate.value, "kind") && invalidCreate.value.kind === "invalid", true);

  const badTime = retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: actor, batchId: "1111111111111111", source: "website", now: "bad" });

  assert.equal(Exit.isExit(badTime) && Exit.isFailure(badTime), true);
  await assert.rejects(() => run(d1, badTime), RangeError);

  const mismatch = retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: { ...actor, memberId: LEAD }, batchId: "1111111111111111", source: "website", now: NOW });

  assert.equal(Exit.isExit(mismatch) && Exit.isFailure(mismatch), true);
  await assert.rejects(() => run(d1, mismatch), /Verified actor does not match memberId/u);

  const noSecret = retryEventRepeatCreate({ ...env, FORM_SECRET: "" }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: actor, batchId: "1111111111111111", source: "website", now: NOW });

  assert.equal(Exit.isExit(noSecret) && Exit.isSuccess(noSecret) && Predicate.hasProperty(noSecret.value, "kind") && noSecret.value.kind === "unavailable_evidence", true);

  const lookupFault = await run(failingD1(() => dbFault), retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { memberId: MEMBER, verifiedMember: actor, batchId: "1111111111111111", source: "website", now: NOW }));

  assert.equal(lookupFault.kind, "unavailable_evidence");
  assert.equal(lookupFault.reason, "owner_lookup");
  assert.ok(lookupFault.cause !== undefined && !(lookupFault.cause instanceof Error) && lookupFault.cause.kind === "store");
  assert.ok(lookupFault.cause.error instanceof D1Failed);
  assert.equal(lookupFault.cause.error.cause, dbFault);
});
