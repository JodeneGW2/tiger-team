import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { D1Failed } from "../src/stores/d1.ts";
import { signCommandId, type CommandComponentInput, type CommandContext } from "../src/command-context.ts";
import {
  PREP_APPROVAL_LEASE_MS,
  assertPrepDraftApprovalActive,
  canDecidePrepDraft,
  isPrepDraftApprovalActive,
  recoverPrepDraftApprovals,
  type PrepDraftApprovalEnv,
  type PrepDraftApprovalRecoverySummary,
} from "../src/prep-draft-approval.ts";
import type { PrepPlan } from "../src/prep-plan.ts";
import { preparePrepDraftComponent } from "../src/prep-draft-commands.ts";
import { processPreparationJob, regenerateBrief, runPreparationMaintenance } from "../src/preparation-commands.ts";
import { SqliteD1, openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { run as runEffect, type WithDb, type WithDbContext, runPrepared } from "./run-effect.ts";

const FORM_SECRET = "synthetic-prep-approval-secret";

const GUILD_ID = "200000000000000001";

const PREP_CHANNEL_ID = "300000000000000004";

const LEADERSHIP_CHANNEL_ID = "300000000000000006";

const BRIEF_MESSAGE_ID = "500000000000000001";

const BOSS_MESSAGE_ID = "500000000000000002";

const BRIEF_TWO_MESSAGE_ID = "500000000000000003";

const BOSS_TWO_MESSAGE_ID = "500000000000000004";

const DRAFT_MESSAGE_ID = "600000000000000001";

const BASE_NOW = "2026-12-10T00:00:00.000Z";

interface RecordedDiscordCall {
  readonly method: string;
  readonly url: string;
  readonly rawBody: string;
}

const replySchema = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({ content: Schema.String }),
});

const modalSchema = Schema.Struct({
  type: Schema.Literal(9),
  data: Schema.Struct({ custom_id: Schema.String }),
});

const draftStateSchema = Schema.Struct({
  status: Schema.String,
  body: Schema.NullOr(Schema.String),
  revision: Schema.Finite,
  approved_by: Schema.NullOr(Schema.String),
  approval_revision: Schema.NullOr(Schema.Finite),
  approval_attempt: Schema.Finite,
  approval_retries: Schema.Finite,
  approval_claimed_at: Schema.NullOr(Schema.String),
});

const countSchema = Schema.Struct({ count: Schema.Finite });

function shiftIso(iso: string, deltaMs: number): string {
  return new Date(Date.parse(iso) + deltaMs).toISOString();
}

async function readReply(response: Response | null): Promise<string> {
  assert.ok(response, "expected a component response");

  return Schema.decodeUnknownSync(replySchema)(await response.json()).data.content;
}

function readDraftState(database: DatabaseSync, id: string) {
  return requireRow(
    database,
    "SELECT status, body, revision, approved_by, approval_revision, approval_attempt, approval_retries, approval_claimed_at FROM prep_ai_drafts WHERE id = ?",
    [id],
    draftStateSchema,
  );
}

function botLogCount(database: DatabaseSync, keyPrefix: string): number {
  return requireRow(
    database,
    "SELECT COUNT(*) AS count FROM bot_log_events WHERE key LIKE ?",
    [`${keyPrefix}%`],
    countSchema,
  ).count;
}

function cloneDatabase(source: DatabaseSync) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  database.deserialize(source.serialize());

  return { database, d1: new SqliteD1(database) };
}

function jobIdOf(database: DatabaseSync, jobKey: string): string {
  return String(database.prepare("SELECT id FROM jobs WHERE job_key = ?").get(jobKey)?.["id"]);
}

function claimDraft(database: DatabaseSync, id: string, approver: string, attempt: number, now: string) {
  database.prepare(`
    UPDATE prep_ai_drafts
    SET status = 'publishing', approved_by = ?, approval_revision = 1, approval_attempt = ?, approval_claimed_at = ?
    WHERE id = ?
  `).run(approver, attempt, now, id);
}

function seedBrief(database: DatabaseSync, channel: string) {
  database.prepare(`
    INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at)
    VALUES (1, ?, ?, ?, '[]', ?, ?)
  `).run(channel, BRIEF_MESSAGE_ID, `https://discord.com/channels/${GUILD_ID}/${channel}/${BRIEF_MESSAGE_ID}`, BASE_NOW, BASE_NOW);
}

function seedBossReceipt(database: DatabaseSync, id: string, starterId: string, state: "posting" | "failed", provenance: { actor_id: string } | { approval: { draft_id: string; revision: number; attempt: number; approved_by: string } }) {
  const payload = { target: "boss", raid_id: 1, boss: "Boss One", channel_id: PREP_CHANNEL_ID, thread_name: "Prep · Boss One · Hyjal", ...provenance };
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
    VALUES (?, ?, 'preparation_post', ?, ?, 1, ?, ?, ?)
  `).run(id, id, JSON.stringify(payload), state, `${PREP_CHANNEL_ID}:${starterId}`, BASE_NOW, BASE_NOW);
}

function seedFixture(database: DatabaseSync, options: { readonly withPublishedMessages?: boolean } = {}): void {
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES
      ('gm', 'Guild Master', 'gm', '[]', '2026-09-01T00:00:00.000Z'),
      ('lead', 'Raid Lead', 'officer', '["raid_lead"]', '2026-09-01T00:00:00.000Z'),
      ('lead-2', 'Raid Lead Two', 'officer', '["raid_lead"]', '2026-09-01T00:00:00.000Z'),
      ('officer', 'Officer', 'officer', '[]', '2026-09-01T00:00:00.000Z'),
      ('raider', 'Raider One', 'raider', '[]', '2026-09-01T00:00:00.000Z')
  `).run();
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title)
    VALUES
      (1, '2026-12-13T02:00:00.000Z', '2026-12-13T04:00:00.000Z', 'Hyjal Summit', 20, 'planned', 'Hyjal'),
      (2, '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'Black Temple', 20, 'planned', 'Temple')
  `).run();
  database.prepare(`
    INSERT INTO raid_bosses (raid_id, boss, position, status)
    VALUES (1, 'Boss One', 1, 'progress'), (2, 'Boss Two', 1, 'progress')
  `).run();
  database.prepare(`
    INSERT INTO signups (raid_id, member_id, state, updated_at)
    VALUES (1, 'raider', 'in', '2026-12-09T00:00:00.000Z'), (2, 'raider', 'in', '2026-12-09T00:00:00.000Z')
  `).run();

  if (options.withPublishedMessages !== false) {
    database.prepare(`
      INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at)
      VALUES
        (1, ?, ?, ?, '[]', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
        (2, ?, ?, ?, '[]', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
    `).run(
      PREP_CHANNEL_ID, BRIEF_MESSAGE_ID, `https://discord.com/channels/${GUILD_ID}/${PREP_CHANNEL_ID}/${BRIEF_MESSAGE_ID}`,
      PREP_CHANNEL_ID, BRIEF_TWO_MESSAGE_ID, `https://discord.com/channels/${GUILD_ID}/${PREP_CHANNEL_ID}/${BRIEF_TWO_MESSAGE_ID}`,
    );
    database.prepare(`
      INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at)
      VALUES
        (1, 'Boss One', ?, ?, '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
        (2, 'Boss Two', ?, ?, '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
    `).run(BOSS_MESSAGE_ID, BOSS_MESSAGE_ID, BOSS_TWO_MESSAGE_ID, BOSS_TWO_MESSAGE_ID);
  }
}

function insertReadyDraft(
  database: DatabaseSync,
  input: {
    readonly id: string;
    readonly raidId?: number;
    readonly actorId?: string;
    readonly body?: string;
    readonly bossPlans?: string;
    readonly assignedMemberIds?: string;
    readonly messageId?: string;
  },
): void {
  database.prepare(`
    INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, message_id, created_at, updated_at)
    VALUES (?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.raidId ?? 1,
    input.actorId ?? "officer",
    input.body ?? "Plan A",
    input.bossPlans ?? '{"Boss One":"Boss Plan A"}',
    input.assignedMemberIds ?? '["raider"]',
    input.messageId ?? DRAFT_MESSAGE_ID,
    BASE_NOW,
    BASE_NOW,
  );
}

function makeEnv(d1: D1Database, overrides: Partial<Pick<PrepDraftApprovalEnv, "DISCORD_PREP_CHANNEL_ID" | "DISCORD_RAID_LEADERSHIP_CHANNEL_ID">> = {}): WithDb<PrepDraftApprovalEnv> {
  return {
    DB: d1,
    ASSETS: { async fetch() { return new Response("[]", { status: 200 }); } },
    FILES: { async get() { return null; } },
    JOBS: { async send() {} },
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_PREP_CHANNEL_ID: "DISCORD_PREP_CHANNEL_ID" in overrides ? overrides.DISCORD_PREP_CHANNEL_ID : PREP_CHANNEL_ID,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: "DISCORD_RAID_LEADERSHIP_CHANNEL_ID" in overrides ? overrides.DISCORD_RAID_LEADERSHIP_CHANNEL_ID : LEADERSHIP_CHANNEL_ID,
    FORM_SECRET,
    AI: { async run() { return { choices: [{ message: { content: "{}" } }] }; } },
    AI_GATEWAY_NAME: "default",
  };
}

function makeContext(env: WithDb<PrepDraftApprovalEnv>, transport: typeof fetch, now: string): WithDbContext<CommandContext> {
  // SAFETY: handlePrepDraftComponent reads only PrepDraftApprovalEnv fields.
  const commandEnv = env as WithDb<CommandContext["env"]>;

  return { env: commandEnv, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now };
}

function prepAccess(url: string, channelId: string) {
  if (url.endsWith(`/channels/${channelId}`)) {
    return Response.json({ id: channelId, guild_id: GUILD_ID, type: 0, parent_id: null, permission_overwrites: [] });
  }

  if (url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
    return Response.json([
      { id: GUILD_ID, permissions: "0" },
      { id: "900000000000000001", permissions: String((1n << 10n) | (1n << 11n) | (1n << 16n)) },
    ]);
  }

  if (url.endsWith(`/guilds/${GUILD_ID}/members/100000000000000001`)) {
    return Response.json({ user: { id: "100000000000000001" }, roles: ["900000000000000001"] });
  }

  return undefined;
}

function createDiscordTransport(onRequest?: (call: RecordedDiscordCall) => Promise<Response | undefined> | Response | undefined) {
  const calls: RecordedDiscordCall[] = [];
  let nextId = 700_000_000_000_000_000n;
  const messages = new Map<string, string>();
  const posts: { readonly id: string; readonly url: string; readonly rawBody: string }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? "GET";
    const rawBody = String(init?.body ?? "");
    const call: RecordedDiscordCall = { method, url, rawBody };

    if (onRequest !== undefined) {
      const override = await onRequest(call);

      if (override !== undefined) {
        calls.push(call);

        return override;
      }
    }

    calls.push(call);

    if (method === "GET" && (url.endsWith("/messages") || url.includes("/messages?"))) {
      return Response.json([]);
    }

    if (method === "GET" && (url.endsWith(`/channels/${PREP_CHANNEL_ID}/messages/${BOSS_MESSAGE_ID}`) || url.endsWith(`/channels/${PREP_CHANNEL_ID}/messages/${BOSS_TWO_MESSAGE_ID}`))) {
      const id = url.split("/").at(-1) ?? "";

      return Response.json({ id, channel_id: PREP_CHANNEL_ID });
    }

    const access = method === "GET" ? prepAccess(url, PREP_CHANNEL_ID) : undefined;

    if (access) return access;

    if (method === "PATCH") {
      const messageId = url.split("/").at(-1) ?? "";
      messages.set(messageId, rawBody);

      return Response.json({ id: messageId, channel_id: PREP_CHANNEL_ID });
    }

    if (method === "POST" && url.endsWith("/messages")) {
      nextId += 1n;
      const id = nextId.toString();
      posts.push({ id, url, rawBody });
      messages.set(id, rawBody);

      return Response.json({ id, channel_id: PREP_CHANNEL_ID });
    }

    if (method === "POST" && url.endsWith("/threads")) {
      const messageId = url.split("/").at(-2) ?? "";

      return Response.json({ id: messageId });
    }

    return new Response("unexpected", { status: 404 });
  };

  return { calls, messages, posts, transport };
}

function wrapDatabase(d1: SqliteD1, onPrepare: (query: string, statement: D1PreparedStatement) => D1PreparedStatement): D1Database {
  return {
    prepare: (query: string) => onPrepare(query, d1.prepare(query)),
    batch: statements => d1.batch(statements),
  };
}

function beforeOnce(d1: SqliteD1, sql: string, hook: "beforeFirst" | "beforeRun" | "beforeAll", inject: () => Promise<void>) {
  let fired = false;

  return wrapDatabase(d1, (query, statement) => {
    if (fired || !query.includes(sql)) return statement;

    return interceptStatement(statement, {
      async [hook]() {
        if (fired) return;
        fired = true;
        await inject();
      },
    });
  });
}

function interceptStatement(
  statement: D1PreparedStatement,
  hooks: {
    readonly beforeAll?: () => Promise<void>;
    readonly beforeFirst?: () => Promise<void>;
    readonly beforeRun?: () => Promise<void>;
  },
): D1PreparedStatement {
  let bound = statement;

  const proxy: D1PreparedStatement = {
    bind(...values: D1Value[]): D1PreparedStatement {
      bound = statement.bind(...values);

      return proxy;
    },
    async run(): Promise<D1Result> {
      if (hooks.beforeRun !== undefined) await hooks.beforeRun();

      return bound.run();
    },
    async first<RecordRow extends object>(): Promise<RecordRow | null> {
      if (hooks.beforeFirst !== undefined) await hooks.beforeFirst();

      return bound.first<RecordRow>();
    },
    async all<RecordRow extends object>(): Promise<{ readonly results: RecordRow[] }> {
      if (hooks.beforeAll !== undefined) await hooks.beforeAll();

      return bound.all<RecordRow>();
    },
  };

  return proxy;
}

async function clickButton(ctx: WithDbContext<CommandContext>, actorId: string, action: string, reference: string): Promise<Response | null> {
  const input: CommandComponentInput = {
    id: `btn-${action}-${reference}`,
    type: 3,
    actorId,
    token: "t",
    channelId: LEADERSHIP_CHANNEL_ID,
    customId: await signCommandId("prep", action, reference, FORM_SECRET),
    values: new Map(),
    selectedValues: [],
    messageId: DRAFT_MESSAGE_ID,
  };

  return runPrepared(ctx.env, preparePrepDraftComponent(input, ctx));
}

function clickCurrentApprove(ctx: WithDbContext<CommandContext>, database: DatabaseSync, actorId: string, id: string) {
  return clickButton(ctx, actorId, "pub", `${id}_${readDraftState(database, id).revision.toString(36)}`);
}

async function submitEditModal(ctx: WithDbContext<CommandContext>, actorId: string, customId: string, body: string): Promise<string> {
  return readReply(await runPrepared(ctx.env, preparePrepDraftComponent({
    id: `submit-${actorId}`,
    type: 5,
    actorId,
    token: "t",
    channelId: LEADERSHIP_CHANNEL_ID,
    customId,
    values: new Map([["body", body]]),
    selectedValues: [],
    messageId: DRAFT_MESSAGE_ID,
  }, ctx)));
}

const interrupt: PrepPlan["bosses"][number]["assignments"][number] = { category: "interrupts", primary: { id: "raider", name: "Raider One" }, backup: null };

function editablePlan(notes = "Watch the cast.", assignments = [interrupt]): PrepPlan {
  return { bosses: [{ boss: "Boss One", assignments, notes, sources: [] }], removed: [] };
}

const pickerSchema = Schema.Struct({
  data: Schema.Struct({
    components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({
      custom_id: Schema.String,
      label: Schema.optional(Schema.String),
      options: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String }))),
    })) })),
  }),
});

const cardSchema = Schema.Struct({
  embeds: Schema.Array(Schema.Struct({ description: Schema.String })),
  components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) })),
});

async function pick(ctx: WithDbContext<CommandContext>, customId: string, value?: string) {
  return runPrepared(ctx.env, preparePrepDraftComponent({
    id: "select", type: 3, actorId: "lead", token: "t", channelId: LEADERSHIP_CHANNEL_ID,
    customId, values: new Map(), selectedValues: value === undefined ? [] : [value], messageId: DRAFT_MESSAGE_ID,
  }, ctx));
}

async function picker(response: Response | null) {
  const { data } = Schema.decodeUnknownSync(pickerSchema)(await response?.json());
  const menu = data.components[0]?.components[0];
  assert.ok(menu?.options && menu.options.length > 0 && menu.options.length <= 25);
  assert.ok(menu.custom_id.length <= 100);

  return { id: menu.custom_id, options: menu.options, buttons: data.components[1]?.components ?? [] };
}

function seedDuties(database: DatabaseSync, id: string, plan = editablePlan()) {
  seedFixture(database);
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, 'officer', 'in', ?)").run(BASE_NOW);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('raider', 'Raider', 'One', 'mage', 'fire', 'ranged', 1), ('officer', 'Second', 'Mage', 'mage', 'fire', 'ranged', 1)").run();
  insertReadyDraft(database, { id, body: "interrupts: Raider One", bossPlans: JSON.stringify(plan) });
}

async function notesModal(ctx: WithDbContext<CommandContext>, id: string) {
  const menu = await picker(await clickButton(ctx, "lead", "edit", id));
  const notes = menu.options.find(option => option.label === "Edit notes");
  assert.ok(notes);

  return Schema.decodeUnknownSync(modalSchema)(await (await pick(ctx, menu.id, notes.value))?.json());
}

test("editing an interrupt publishes the same member in the brief, boss post and saved IDs", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedDuties(database, "d1");
  const discord = createDiscordTransport();
  const ctx = makeContext(makeEnv(d1), discord.transport, BASE_NOW);
  assert.match(await readReply(await clickButton(ctx, "officer", "edit", "d1")), /Raid Lead or GM/u);
  const menu = await picker(await clickButton(ctx, "lead", "edit", "d1"));
  const duty = menu.options.find(option => option.label.includes("interrupts"));
  assert.ok(duty);
  const members = await picker(await pick(ctx, menu.id, duty.value));
  assert.ok(members.options.some(option => option.value === "officer" && option.label === "Second Mage"));
  assert.match(await readReply(await pick(ctx, members.id, "gm")), /eligible/u);
  assert.equal(readDraftState(database, "d1").revision, 1);
  assert.match(await readReply(await pick(ctx, members.id, "officer")), /saved/u);
  assert.match(await readReply(await pick(ctx, members.id, "raider")), /changed/u);
  assert.equal(database.prepare("SELECT assigned_member_ids FROM prep_ai_drafts WHERE id = 'd1'").get()?.["assigned_member_ids"], '["officer"]');
  assert.match(readDraftState(database, "d1").body ?? "", /interrupts: Second Mage/u);
  database.prepare("UPDATE prep_ai_drafts SET body = 'stale brief' WHERE id = 'd1'").run();
  assert.match(await readReply(await clickCurrentApprove(ctx, database, "gm", "d1")), /Approved/u);

  for (const id of [BRIEF_MESSAGE_ID, BOSS_MESSAGE_ID]) {
    const text = discord.messages.get(id) ?? "";
    assert.match(text, /interrupts: Second Mage/u);
    assert.match(text, /Watch the cast/u);
    assert.doesNotMatch(text, /Raider One/u);
  }

  assert.match(await readReply(await pick(ctx, members.id, "raider")), /closed|approved/u);
  assert.equal(discord.calls.some(call => call.url.includes("/users/@me/channels")), false);
});

test("editing notes keeps the interrupt and does not read a member from the text", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedDuties(database, "d1");
  const discord = createDiscordTransport();
  const ctx = makeContext(makeEnv(d1), discord.transport, BASE_NOW);
  const modal = await notesModal(ctx, "d1");
  assert.match(await submitEditModal(ctx, "lead", modal.data.custom_id, "Ask Second Mage to check the timer."), /saved/u);
  assert.match(await submitEditModal(ctx, "lead", await signCommandId("prep", "edit", "d1", FORM_SECRET), "Unversioned"), /changed/u);
  assert.equal(database.prepare("SELECT assigned_member_ids FROM prep_ai_drafts WHERE id = 'd1'").get()?.["assigned_member_ids"], '["raider"]');
  assert.match(await readReply(await clickCurrentApprove(ctx, database, "lead", "d1")), /Approved/u);

  for (const id of [BRIEF_MESSAGE_ID, BOSS_MESSAGE_ID]) {
    const text = discord.messages.get(id) ?? "";
    assert.match(text, /interrupts: Raider One/u);
    assert.match(text, /Ask Second Mage to check the timer/u);
    assert.doesNotMatch(text, /Watch the cast|Unversioned/u);
  }
});

test("Edit refuses notes that a post would cut and still lets an oversized plan get shorter", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const [first] = editablePlan().bosses;
  assert.ok(first);
  const plan: PrepPlan = { bosses: [first, { ...first, boss: "Boss Two", notes: "b".repeat(1_700) }, { ...first, boss: "Boss Three", notes: "c".repeat(1_700) }], removed: [] };
  seedDuties(database, "d1", plan);
  insertReadyDraft(database, { id: "d2", bossPlans: JSON.stringify(editablePlan("x".repeat(2_400))) });
  const ctx = makeContext(makeEnv(d1), createDiscordTransport().transport, BASE_NOW);
  const save = async (id: string, notes: string) => submitEditModal(ctx, "lead", (await notesModal(ctx, id)).data.custom_id, notes);
  assert.match(await save("d1", "a".repeat(1_900)), /too long/u);
  assert.match(await save("d1", "a".repeat(600)), /too long/u);
  assert.equal(readDraftState(database, "d1").revision, 1);
  assert.match(await save("d1", "a".repeat(100)), /saved/u);
  assert.match(await save("d2", "x".repeat(2_300)), /saved/u);
});

test("the picker and approval recheck away notices against the actual assignments", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedDuties(database, "d1");
  const discord = createDiscordTransport();
  const ctx = makeContext(makeEnv(d1), discord.transport, BASE_NOW);
  const choices = await picker(await clickButton(ctx, "lead", "edit", "d1"));
  const members = await picker(await pick(ctx, choices.id, choices.options[1]?.value));
  const away = database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('officer', '2026-12-12', '2026-12-13', 'travel', ?)");
  away.run(BASE_NOW);
  assert.match(await readReply(await pick(ctx, members.id, "officer")), /eligible/u);
  database.prepare("DELETE FROM absences WHERE member_id = 'officer'").run();
  assert.match(await readReply(await pick(ctx, members.id, "officer")), /saved/u);
  database.prepare("UPDATE prep_ai_drafts SET assigned_member_ids = '[]' WHERE id = 'd1'").run();
  away.run(BASE_NOW);
  assert.match(await readReply(await clickCurrentApprove(ctx, database, "lead", "d1")), /away/u);
  assert.equal(readDraftState(database, "d1").status, "ready");
  assert.equal(discord.messages.has(BRIEF_MESSAGE_ID), false);
});

test("the signed picker pages through duties and eligible members and changes only the selected backup", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const id = "a-0123456789abcdef0123";

  const assignments = Array.from({ length: 40 }, (_, index) => ({
    ...interrupt, primary: { id: `extra${index}`, name: `Mage ${index}` },
    backup: index === 37 ? interrupt.primary : null,
  }));

  seedDuties(database, id, editablePlan("Stack up.", assignments));
  database.prepare("UPDATE prep_ai_drafts SET revision = 1200 WHERE id = ?").run(id);

  for (const { primary } of assignments) {
    database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, 'raider', ?)").run(primary.id, primary.name, BASE_NOW);
    database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, ?, 'in', ?)").run(primary.id, BASE_NOW);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Mage', ?, 'mage', 'fire', 'ranged', 1)").run(primary.id, primary.name.slice(5));
  }

  const ctx = makeContext(makeEnv(d1), createDiscordTransport().transport, BASE_NOW);

  const next = async (menu: Awaited<ReturnType<typeof picker>>) => {
    const button = menu.buttons.find(item => item.label === "Next");
    assert.ok(button && button.custom_id.length <= 100);

    return picker(await pick(ctx, button.custom_id));
  };

  const first = await picker(await clickButton(ctx, "lead", "edit", id));
  const second = await next(first);
  const backup = second.options.find(option => option.label.includes("backup"));
  assert.ok(backup);
  const members = await picker(await pick(ctx, second.id, backup.value));
  const more = await next(members);
  assert.ok(more.buttons.some(item => item.label === "Previous"));
  assert.ok(more.options.some(option => option.value === "officer"));
  assert.ok(![...members.options, ...more.options].some(option => option.value === "extra37"));
  assert.match(await readReply(await pick(ctx, more.id, "officer")), /saved/u);
  assert.match(readDraftState(database, id).body ?? "", /interrupts: Mage 37 \(backup: Second Mage\)/u);
});

test("an old prep draft asks for a new draft on Edit and still approves its saved posts", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedFixture(database);
  insertReadyDraft(database, { id: "old" });
  const discord = createDiscordTransport();
  const ctx = makeContext(makeEnv(d1), discord.transport, BASE_NOW);
  assert.match(await readReply(await clickButton(ctx, "lead", "edit", "old")), /new draft/u);
  assert.match(await readReply(await clickButton(ctx, "lead", "approve", "old")), /Approved/u);
  assert.match(discord.messages.get(BRIEF_MESSAGE_ID) ?? "", /Plan A/u);
  assert.match(discord.messages.get(BOSS_MESSAGE_ID) ?? "", /Boss Plan A/u);
  insertReadyDraft(database, { id: "old-discard" });
  assert.match(await readReply(await clickButton(ctx, "lead", "discard", "old-discard")), /discarded/u);
});

test("crashed publishing draft is reported in progress during lease and recovered after lease expires", async () => {
  const { database, d1 } = openMigratedDatabase();
  const patchReached = deferred();
  const releaseCrashed = deferred();
  let restarted: DatabaseSync | undefined;
  let firstCall: Promise<Response | null> | undefined;

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1", actorId: "officer" });

    const crashedDiscord = createDiscordTransport(async (call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        patchReached.resolve();
        await releaseCrashed.promise;

        return new Response("aborted", { status: 500 });
      }

      return undefined;
    });

    const env = makeEnv(d1);
    firstCall = clickButton(makeContext(env, crashedDiscord.transport, BASE_NOW), "lead", "approve", "d1");
    await patchReached.promise;

    const midCrash = readDraftState(database, "d1");
    assert.equal(midCrash.status, "publishing", "persisted publishing state before crash");
    assert.equal(midCrash.approved_by, "lead", "persisted approver distinct from requester");
    assert.equal(midCrash.approval_revision, 1);
    assert.equal(midCrash.approval_attempt, 1);

    const snapshot = cloneDatabase(database);
    restarted = snapshot.database;
    const restartedEnv = makeEnv(snapshot.d1);
    const activeDiscord = createDiscordTransport();

    const duringLease = await readReply(await clickButton(makeContext(restartedEnv, activeDiscord.transport, shiftIso(BASE_NOW, 60_000)), "lead-2", "approve", "d1"));
    assert.match(duringLease, /already being published/u);
    assert.equal(activeDiscord.calls.length, 0);

    const editDuringLease = await readReply(await clickButton(makeContext(restartedEnv, activeDiscord.transport, shiftIso(BASE_NOW, 60_000)), "lead-2", "edit", "d1"));
    assert.match(editDuringLease, /already being published/u);

    const discardDuringLease = await readReply(await clickButton(makeContext(restartedEnv, activeDiscord.transport, shiftIso(BASE_NOW, 60_000)), "lead-2", "discard", "d1"));
    assert.match(discardDuringLease, /already being published/u);

    const afterLease = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
    const reply = await readReply(await clickButton(makeContext(restartedEnv, activeDiscord.transport, afterLease), "lead-2", "approve", "d1"));
    assert.match(reply, /Approved prep brief:/u);
    const after = readDraftState(restarted, "d1");
    assert.equal(after.status, "approved");
    assert.equal(after.approved_by, "lead-2");
    assert.equal(after.approval_attempt, 2);
    assert.equal(activeDiscord.posts.length, 0, "prior brief message is patched, not duplicated");
    assert.match(activeDiscord.messages.get(DRAFT_MESSAGE_ID) ?? "", /Approved by <@lead-2>:/u);
  } finally {
    releaseCrashed.resolve();
    await firstCall?.catch(() => undefined);
    restarted?.close();
    database.close();
  }
});

test("recovery finishes an interrupted approval without the original caller after restart", async () => {
  const { database, d1 } = openMigratedDatabase();
  const patchReached = deferred();
  const releaseCrashed = deferred();
  let restarted: DatabaseSync | undefined;
  let firstCall: Promise<Response | null> | undefined;

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1", actorId: "officer", body: "Recovered plan", bossPlans: '{"Boss One":"Recovered boss"}' });

    const crashedDiscord = createDiscordTransport(async (call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        patchReached.resolve();
        await releaseCrashed.promise;

        return new Response("aborted", { status: 500 });
      }

      return undefined;
    });

    firstCall = clickButton(makeContext(makeEnv(d1), crashedDiscord.transport, BASE_NOW), "lead", "approve", "d1");
    await patchReached.promise;

    const snapshot = cloneDatabase(database);
    restarted = snapshot.database;
    const restartedEnv = makeEnv(snapshot.d1);
    const discord = createDiscordTransport();

    const tooEarly = await runEffect(restartedEnv, recoverPrepDraftApprovals(restartedEnv, shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS - 1_000), regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(tooEarly, { scanned: 0, approved: 0, reopened: 0, deferred: 0, skipped: 0 });
    assert.equal(discord.calls.length, 0);

    await runEffect(restartedEnv, runPreparationMaintenance(restartedEnv, shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS), withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.equal(discord.posts.length, 0);
    assert.match(discord.messages.get(BRIEF_MESSAGE_ID) ?? "", /Recovered plan/u);
    assert.match(discord.messages.get(BOSS_MESSAGE_ID) ?? "", /Recovered boss/u);
    assert.match(discord.messages.get(DRAFT_MESSAGE_ID) ?? "", /Approved by <@lead>:/u);
    assert.match(discord.messages.get(DRAFT_MESSAGE_ID) ?? "", /"components":\[\]/u);
    assert.equal(readDraftState(restarted, "d1").status, "approved");

    const callsBeforeRepeat = discord.calls.length;
    const repeated = await runEffect(restartedEnv, recoverPrepDraftApprovals(restartedEnv, shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS * 2), regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(repeated, { scanned: 0, approved: 0, reopened: 0, deferred: 0, skipped: 0 });
    assert.equal(discord.calls.length, callsBeforeRepeat, "re-running recovery causes no extra Discord writes");
  } finally {
    releaseCrashed.resolve();
    await firstCall?.catch(() => undefined);
    restarted?.close();
    database.close();
  }
});

test("recovery reopens interrupted approvals when authority is revoked, roster changes, or raid is cancelled", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1", actorId: "officer" });
    claimDraft(database, "d1", "lead", 1, BASE_NOW);
    database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();

    const discord = createDiscordTransport();
    const env = makeEnv(d1);
    const t1 = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);

    const revoked = await runEffect(env, recoverPrepDraftApprovals(env, t1, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(revoked, { scanned: 1, approved: 0, reopened: 1, deferred: 0, skipped: 0 });
    assert.equal(discord.calls.length, 0, "revoked actor executes zero Discord writes");
    const afterRevoke = readDraftState(database, "d1");
    assert.equal(afterRevoke.status, "ready");
    assert.equal(afterRevoke.approved_by, null);
    assert.equal(afterRevoke.approval_revision, null);
    assert.equal(afterRevoke.approval_attempt, 2, "attempt stays monotonic after reopen");
    assert.ok(botLogCount(database, "prep-draft-approval-not_allowed:d1:") >= 1);

    claimDraft(database, "d1", "gm", 3, t1);
    database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('raider', '2026-12-12', '2026-12-13', 'travel', ?)").run(t1);

    const t2 = shiftIso(t1, PREP_APPROVAL_LEASE_MS + 1_000);
    const ineligible = await runEffect(env, recoverPrepDraftApprovals(env, t2, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(ineligible, { scanned: 1, approved: 0, reopened: 1, deferred: 0, skipped: 0 });
    assert.equal(discord.calls.length, 0);
    assert.equal(readDraftState(database, "d1").status, "ready");

    database.prepare("DELETE FROM absences WHERE member_id = 'raider'").run();
    database.prepare(`
      UPDATE prep_ai_drafts
      SET status = 'publishing', approved_by = 'gm', approval_revision = 1, approval_attempt = 5, approval_claimed_at = ?, assigned_member_ids = '[]'
      WHERE id = 'd1'
    `).run(t2);
    database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

    const t3 = shiftIso(t2, PREP_APPROVAL_LEASE_MS + 1_000);
    const cancelled = await runEffect(env, recoverPrepDraftApprovals(env, t3, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(cancelled, { scanned: 1, approved: 0, reopened: 1, deferred: 0, skipped: 0 });
    assert.equal(discord.calls.length, 0);
    assert.equal(readDraftState(database, "d1").status, "ready");

    database.prepare("UPDATE raids SET status = 'planned' WHERE id = 1").run();
    const gmReply = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(t3, 1_000)), "gm", "approve", "d1"));
    assert.match(gmReply, /Approved prep brief:/u);
  } finally {
    database.close();
  }
});

test("recovery settles malformed publishing rows without falling back to the draft requester", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database);
    database.prepare(`
      INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title)
      VALUES (3, '2026-12-15T02:00:00.000Z', '2026-12-15T04:00:00.000Z', 'Sunwell', 20, 'planned', 'Sunwell')
    `).run();
    database.prepare(`
      INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, revision, approved_by, approval_revision, approval_attempt, approval_claimed_at, created_at, updated_at)
      VALUES
        ('no-approver', 1, 'gm', 'publishing', 'Body', 1, NULL, NULL, 1, NULL, ?, ?),
        ('rev-mismatch', 2, 'gm', 'publishing', 'Body', 2, 'gm', 1, 1, ?, ?, ?),
        ('no-body', 3, 'gm', 'publishing', NULL, 1, 'gm', 1, 1, ?, ?, ?)
    `).run(BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW);

    const discord = createDiscordTransport();
    const summary = await runEffect(d1, recoverPrepDraftApprovals(makeEnv(d1), shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000), regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(summary, { scanned: 3, approved: 0, reopened: 3, deferred: 0, skipped: 0 });
    assert.equal(discord.calls.length, 0);
    assert.equal(readDraftState(database, "no-approver").status, "ready");
    assert.equal(readDraftState(database, "rev-mismatch").status, "ready");
    assert.equal(readDraftState(database, "no-body").status, "failed");
    assert.equal(botLogCount(database, "prep-draft-approval-malformed:"), 3);
  } finally {
    database.close();
  }
});

test("recovery retries transient failures up to the attempt cap and stops immediately on unconfirmed or 4xx refusals", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1" });
    claimDraft(database, "d1", "lead", 1, BASE_NOW);

    const env = makeEnv(d1);

    const serverError = createDiscordTransport(async (call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        return new Response("down", { status: 503 });
      }

      return undefined;
    });

    let clock = BASE_NOW;

    for (let retry = 1; retry < MAX_JOB_ATTEMPTS; retry += 1) {
      clock = shiftIso(clock, PREP_APPROVAL_LEASE_MS + 1_000);
      const summary = await runEffect(env, recoverPrepDraftApprovals(env, clock, regenerateBrief, withDiscordGlobalLimit(serverError.transport, createDiscordGlobalLimit())));
      assert.deepEqual(summary, { scanned: 1, approved: 0, reopened: 0, deferred: 1, skipped: 0 });
      const state = readDraftState(database, "d1");
      assert.equal(state.status, "publishing");
      assert.equal(state.approval_retries, retry);
    }

    clock = shiftIso(clock, PREP_APPROVAL_LEASE_MS + 1_000);
    const exhausted = await runEffect(env, recoverPrepDraftApprovals(env, clock, regenerateBrief, withDiscordGlobalLimit(serverError.transport, createDiscordGlobalLimit())));
    assert.deepEqual(exhausted, { scanned: 1, approved: 0, reopened: 1, deferred: 0, skipped: 0 });
    const afterCap = readDraftState(database, "d1");
    assert.equal(afterCap.status, "ready");
    assert.equal(afterCap.approval_retries, 0);
    assert.equal(afterCap.approval_attempt, MAX_JOB_ATTEMPTS + 1);
    assert.equal(botLogCount(database, "prep-draft-approval-failed:d1:"), 1);

    const okDiscord = createDiscordTransport();
    const manualRetry = await readReply(await clickButton(makeContext(env, okDiscord.transport, shiftIso(clock, 1_000)), "lead", "approve", "d1"));
    assert.match(manualRetry, /Approved prep brief:/u);
    assert.equal(readDraftState(database, "d1").approval_attempt, MAX_JOB_ATTEMPTS + 2);

    insertReadyDraft(database, { id: "d-unconfirmed" });
    claimDraft(database, "d-unconfirmed", "lead", 1, clock);

    const unconfirmedPublisher: typeof regenerateBrief = () => {
      const error = new Error("unconfirmed");
      error.name = "PreparationPostUnconfirmedError";

      return Effect.fail(new D1Failed({ operation: "test.unconfirmed", cause: error }));
    };

    const unconfirmedSummary = await runEffect(env, recoverPrepDraftApprovals(env, shiftIso(clock, PREP_APPROVAL_LEASE_MS + 1_000), unconfirmedPublisher, withDiscordGlobalLimit(okDiscord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(unconfirmedSummary, { scanned: 1, approved: 0, reopened: 1, deferred: 0, skipped: 0 });
    assert.equal(readDraftState(database, "d-unconfirmed").status, "ready");
    assert.equal(botLogCount(database, "prep-draft-approval-failed:d-unconfirmed:"), 1);

    insertReadyDraft(database, { id: "d-forbidden" });
    claimDraft(database, "d-forbidden", "lead", 1, clock);

    const forbidden = createDiscordTransport(async (call) => {
      if (call.method === "PATCH") return new Response('{"message":"Missing Access"}', { status: 403 });

      return undefined;
    });

    const forbiddenSummary = await runEffect(env, recoverPrepDraftApprovals(env, shiftIso(clock, PREP_APPROVAL_LEASE_MS + 1_000), regenerateBrief, withDiscordGlobalLimit(forbidden.transport, createDiscordGlobalLimit())));
    assert.deepEqual(forbiddenSummary, { scanned: 1, approved: 0, reopened: 1, deferred: 0, skipped: 0 });
    assert.equal(readDraftState(database, "d-forbidden").status, "ready");
  } finally {
    database.close();
  }
});

test("failure while finalizing approved status after publish keeps publishing state for recovery", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1", body: "Published body" });

    const flakyDb = beforeOnce(d1, "SET status = 'approved'", "beforeRun", async () => {
      throw new Error("simulated D1 timeout after publish");
    });

    const discord = createDiscordTransport();
    const reply = await readReply(await clickButton(makeContext(makeEnv(flakyDb), discord.transport, BASE_NOW), "lead", "approve", "d1"));
    assert.match(reply, /couldn't record the approval/u);
    assert.equal(readDraftState(database, "d1").status, "publishing", "must not revert to ready after publish succeeded");

    const summary = await runEffect(d1, recoverPrepDraftApprovals(makeEnv(d1), shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000), regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(summary, { scanned: 1, approved: 1, reopened: 0, deferred: 0, skipped: 0 });
    assert.equal(readDraftState(database, "d1").status, "approved");
    assert.equal(discord.posts.length, 0);
  } finally {
    database.close();
  }
});

test("competing approvals are serialized per raid while separate raids publish concurrently", async () => {
  const { database, d1 } = openMigratedDatabase();
  const raidOnePaused = deferred();
  const raidTwoPaused = deferred();
  const releaseRaidOne = deferred();
  const releaseRaidTwo = deferred();
  let firstCall: Promise<Response | null> | undefined;
  let otherRaidCall: Promise<Response | null> | undefined;

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1", raidId: 1, body: "Older plan", bossPlans: '{"Boss One":"Boss older"}', messageId: "600000000000000001" });
    insertReadyDraft(database, { id: "d2", raidId: 1, body: "Newer plan", bossPlans: '{"Boss One":"Boss newer"}', messageId: "600000000000000002" });
    insertReadyDraft(database, { id: "r2", raidId: 2, body: "Raid two plan", bossPlans: '{"Boss Two":"Boss two plan"}', messageId: "600000000000000003" });

    const discord = createDiscordTransport(async (call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        raidOnePaused.resolve();
        await releaseRaidOne.promise;
      }

      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_TWO_MESSAGE_ID}`)) {
        raidTwoPaused.resolve();
        await releaseRaidTwo.promise;
      }

      return undefined;
    });

    const env = makeEnv(d1);
    firstCall = clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1");
    await raidOnePaused.promise;

    const competingReply = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(BASE_NOW, 5_000)), "lead-2", "approve", "d2"));
    assert.match(competingReply, /Another prep draft for this raid is already being published/u);
    assert.equal(readDraftState(database, "d2").status, "ready");

    otherRaidCall = clickButton(makeContext(env, discord.transport, shiftIso(BASE_NOW, 5_000)), "lead-2", "approve", "r2");
    await raidTwoPaused.promise;

    releaseRaidOne.resolve();
    releaseRaidTwo.resolve();
    assert.match(await readReply(await firstCall), /Approved prep brief:/u);
    assert.match(await readReply(await otherRaidCall), /Approved prep brief:/u);
    assert.match(discord.messages.get(BRIEF_MESSAGE_ID) ?? "", /Older plan/u);

    const laterReply = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(BASE_NOW, 10_000)), "lead-2", "approve", "d2"));
    assert.match(laterReply, /Approved prep brief:/u);
    assert.match(discord.messages.get(BRIEF_MESSAGE_ID) ?? "", /Newer plan/u);
    assert.equal(readDraftState(database, "d1").status, "approved");
    assert.equal(readDraftState(database, "d2").status, "approved");
  } finally {
    releaseRaidOne.resolve();
    releaseRaidTwo.resolve();
    await Promise.all([firstCall?.catch(() => undefined), otherRaidCall?.catch(() => undefined)]);
    database.close();
  }
});

test("stale writer that lost its claim cannot overwrite a newer plan or revert an active reclaim", async () => {
  const { database, d1 } = openMigratedDatabase();
  const briefPaused = deferred();
  const releaseBrief = deferred();
  let staleCall: Promise<Response | null> | undefined;

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1", body: "Stale plan", bossPlans: '{"Boss One":"Boss stale"}', messageId: "600000000000000001" });
    insertReadyDraft(database, { id: "d2", body: "Fresh plan", bossPlans: '{"Boss One":"Boss fresh"}', messageId: "600000000000000002" });

    let pausedOnce = false;

    const discord = createDiscordTransport(async (call) => {
      if (!pausedOnce && call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        pausedOnce = true;
        briefPaused.resolve();
        await releaseBrief.promise;
      }

      return undefined;
    });

    const env = makeEnv(d1);
    staleCall = clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1");
    await briefPaused.promise;

    const t1 = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
    const recovered = await runEffect(env, recoverPrepDraftApprovals(env, t1, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.equal(recovered.approved, 1);

    const freshReply = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(t1, 1_000)), "lead-2", "approve", "d2"));
    assert.match(freshReply, /Approved prep brief:/u);
    assert.match(discord.messages.get(BOSS_MESSAGE_ID) ?? "", /Boss fresh/u);

    const bossPatchesBeforeResume = discord.calls.filter(call => call.method === "PATCH" && call.url.endsWith(`/messages/${BOSS_MESSAGE_ID}`)).length;
    const cardEditsBeforeResume = discord.calls.filter(call => call.method === "PATCH" && call.url.endsWith("/messages/600000000000000001")).length;

    releaseBrief.resolve();
    const staleReply = await readReply(await staleCall);
    assert.match(staleReply, /already approved/u);

    const bossPatchesAfterResume = discord.calls.filter(call => call.method === "PATCH" && call.url.endsWith(`/messages/${BOSS_MESSAGE_ID}`)).length;
    const cardEditsAfterResume = discord.calls.filter(call => call.method === "PATCH" && call.url.endsWith("/messages/600000000000000001")).length;
    assert.equal(bossPatchesAfterResume, bossPatchesBeforeResume, "fenced transport blocks stale boss PATCH");
    assert.equal(cardEditsAfterResume, cardEditsBeforeResume, "stale writer does not re-edit leadership card");
    assert.match(discord.messages.get(BOSS_MESSAGE_ID) ?? "", /Boss fresh/u);
    assert.equal(readDraftState(database, "d1").status, "approved");
    assert.equal(readDraftState(database, "d2").status, "approved");
  } finally {
    releaseBrief.resolve();
    await staleCall?.catch(() => undefined);
    database.close();
  }
});

test("stale writer failing while a reclaimed attempt is publishing does not reset the draft to ready", async () => {
  const { database, d1 } = openMigratedDatabase();
  const attemptOnePaused = deferred();
  const releaseAttemptOne = deferred();
  const attemptTwoPaused = deferred();
  const releaseAttemptTwo = deferred();
  let callOne: Promise<Response | null> | undefined;
  let callTwo: Promise<PrepDraftApprovalRecoverySummary> | undefined;

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1" });

    let briefCount = 0;

    const discord = createDiscordTransport(async (call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        briefCount += 1;

        if (briefCount === 1) {
          attemptOnePaused.resolve();
          await releaseAttemptOne.promise;

          return new Response("boom", { status: 500 });
        }

        attemptTwoPaused.resolve();
        await releaseAttemptTwo.promise;
      }

      return undefined;
    });

    const env = makeEnv(d1);
    callOne = clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1");
    await attemptOnePaused.promise;

    callTwo = runEffect(env, recoverPrepDraftApprovals(env, shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000), regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    await attemptTwoPaused.promise;

    releaseAttemptOne.resolve();
    const replyOne = await readReply(await callOne);
    assert.match(replyOne, /already being published/u);
    const active = readDraftState(database, "d1");
    assert.equal(active.status, "publishing", "active reclaim remains publishing");
    assert.equal(active.approval_attempt, 2);

    releaseAttemptTwo.resolve();
    await callTwo;
    assert.equal(readDraftState(database, "d1").status, "approved");
  } finally {
    releaseAttemptOne.resolve();
    releaseAttemptTwo.resolve();
    await Promise.all([callOne?.catch(() => undefined), callTwo?.catch(() => undefined)]);
    database.close();
  }
});

test("authority revoked mid-publish blocks subsequent Discord writes and reopens the draft", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1", bossPlans: '{"Boss One":"Blocked boss"}' });

    const discord = createDiscordTransport(async (call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();
      }

      return undefined;
    });

    const reply = await readReply(await clickButton(makeContext(makeEnv(d1), discord.transport, BASE_NOW), "lead", "approve", "d1"));
    assert.equal(reply, "Only the Raid Lead or GM can approve or discard a prep draft.");
    assert.equal(discord.messages.has(BOSS_MESSAGE_ID), false, "boss PATCH is blocked after authority revocation");
    assert.equal(readDraftState(database, "d1").status, "ready");
  } finally {
    database.close();
  }
});

test("concurrent recovery sweeps claim a stale draft once and skip the losing sweep", async () => {
  const { database, d1 } = openMigratedDatabase();
  const bothScanned = deferred();
  const paused = deferred();
  const release = deferred();
  let scanCount = 0;

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1" });
    claimDraft(database, "d1", "lead", 1, BASE_NOW);

    const racedDb = wrapDatabase(d1, (query, statement) => {
      if (query.includes("WHERE status = 'publishing' AND julianday")) {
        return interceptStatement(statement, {
          async beforeAll() {
            scanCount += 1;

            if (scanCount === 2) bothScanned.resolve();
            await bothScanned.promise;
          },
        });
      }

      return statement;
    });

    const discord = createDiscordTransport(async (call) => {
      if (call.method === "PATCH" && call.url.endsWith(`/messages/${BRIEF_MESSAGE_ID}`)) {
        paused.resolve();
        await release.promise;
      }

      return undefined;
    });

    const env = makeEnv(racedDb);
    const later = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
    const first = runEffect(env, recoverPrepDraftApprovals(env, later, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    const second = runEffect(env, recoverPrepDraftApprovals(env, later, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));

    await paused.promise;
    release.resolve();
    const results = await Promise.all([first, second]);
    const totalApproved = results.reduce((sum, item) => sum + item.approved, 0);
    const totalSkipped = results.reduce((sum, item) => sum + item.skipped, 0);
    assert.equal(totalApproved, 1);
    assert.equal(totalSkipped, 1);
    assert.equal(readDraftState(database, "d1").approval_attempt, 2);
  } finally {
    bothScanned.resolve();
    release.resolve();
    database.close();
  }
});

test("edits between read and claim reject stale approvals, discards, and stale edit modals", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedDuties(database, "d1");

    const discord = createDiscordTransport();
    const plainEnv = makeEnv(d1);
    const ctx = makeContext(plainEnv, discord.transport, BASE_NOW);
    const openNotes = async () => (await notesModal(ctx, "d1")).data.custom_id;

    const racedApproveDb = beforeOnce(d1, "FROM absences", "beforeAll", async () => {
      assert.equal(await submitEditModal(makeContext(plainEnv, discord.transport, BASE_NOW), "lead-2", await openNotes(), "New body"), "Prep draft saved. The Raid Lead or GM can approve it now.");
    });

    const approveReply = await readReply(await clickButton(makeContext(makeEnv(racedApproveDb), discord.transport, BASE_NOW), "lead", "approve", "d1"));
    assert.match(approveReply, /changed while you approved it/u);
    assert.equal(readDraftState(database, "d1").status, "ready");
    assert.match(readDraftState(database, "d1").body ?? "", /New body/u);
    assert.equal(readDraftState(database, "d1").revision, 2);
    assert.equal(discord.messages.has(BRIEF_MESSAGE_ID), false);

    const modalOne = await notesModal(ctx, "d1");
    const modalTwo = await notesModal(ctx, "d1");

    assert.equal(await submitEditModal(ctx, "lead-2", modalTwo.data.custom_id, "Third body"), "Prep draft saved. The Raid Lead or GM can approve it now.");
    assert.match(await submitEditModal(ctx, "lead", modalOne.data.custom_id, "Stale edit"), /changed while you edited it/u);
    assert.match(readDraftState(database, "d1").body ?? "", /Third body/u);
    assert.equal(readDraftState(database, "d1").revision, 3);

    const racedEditDb = beforeOnce(d1, "SET body = ?, revision = revision + 1", "beforeRun", async () => {
      assert.equal(await submitEditModal(ctx, "lead-2", await openNotes(), "Same-tick winner"), "Prep draft saved. The Raid Lead or GM can approve it now.");
    });

    assert.match(await submitEditModal(makeContext(makeEnv(racedEditDb), discord.transport, BASE_NOW), "lead", await openNotes(), "Same-tick loser"), /changed while you edited it/u);
    assert.match(readDraftState(database, "d1").body ?? "", /Same-tick winner/u);
    assert.equal(readDraftState(database, "d1").revision, 4);

    const racedDiscardDb = beforeOnce(d1, "SET status = 'discarded'", "beforeRun", async () => {
      assert.equal(await submitEditModal(ctx, "lead-2", await openNotes(), "Fourth body"), "Prep draft saved. The Raid Lead or GM can approve it now.");
    });

    const discardReply = await readReply(await clickButton(makeContext(makeEnv(racedDiscardDb), discord.transport, BASE_NOW), "lead", "discard", "d1"));
    assert.match(discardReply, /changed before you discarded it/u);
    assert.equal(readDraftState(database, "d1").status, "ready");
    assert.match(readDraftState(database, "d1").body ?? "", /Fourth body/u);

    const racedAuthDb = beforeOnce(d1, "SET status = 'publishing'", "beforeFirst", async () => {
      database.prepare("UPDATE members SET left_at = ? WHERE id = 'lead'").run(BASE_NOW);
    });

    const revokedReply = await readReply(await clickCurrentApprove(makeContext(makeEnv(racedAuthDb), discord.transport, BASE_NOW), database, "lead", "d1"));
    assert.equal(revokedReply, "Only the Raid Lead or GM can approve or discard a prep draft.");
    assert.equal(readDraftState(database, "d1").status, "ready");
    assert.equal(discord.messages.has(BRIEF_MESSAGE_ID), false);
  } finally {
    database.close();
  }
});

test("versioned edit modal handles underscores and skips stale card PATCH when superseded", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedDuties(database, "draft_with_under");

    const discord = createDiscordTransport();
    const plainEnv = makeEnv(d1);
    const ctx = makeContext(plainEnv, discord.transport, BASE_NOW);
    const modal = await notesModal(ctx, "draft_with_under");

    const racedCardDb = beforeOnce(d1, "SELECT 1 AS ok FROM prep_ai_drafts WHERE id = ? AND status = 'ready' AND revision = ?", "beforeFirst", async () => {
      assert.equal(await submitEditModal(ctx, "lead-2", (await notesModal(ctx, "draft_with_under")).data.custom_id, "Newest card text"), "Prep draft saved. The Raid Lead or GM can approve it now.");
    });

    assert.equal(await submitEditModal(makeContext(makeEnv(racedCardDb), discord.transport, BASE_NOW), "lead", modal.data.custom_id, "Older card text"), "Prep draft saved. The Raid Lead or GM can approve it now.");
    assert.match(discord.messages.get(DRAFT_MESSAGE_ID) ?? "", /Newest card text/u);
    assert.match(await submitEditModal(ctx, "lead", modal.data.custom_id, "Too late"), /changed while you edited it/u);

    const longId = "draft-with-twenty-four-c";
    insertReadyDraft(database, { id: longId, body: "Long id body", bossPlans: JSON.stringify(editablePlan()), messageId: "600000000000000100" });
    const longModal = await notesModal(ctx, longId);
    assert.ok(longModal.data.custom_id.length <= 100);
    assert.equal(await submitEditModal(ctx, "lead", longModal.data.custom_id, "Long id updated"), "Prep draft saved. The Raid Lead or GM can approve it now.");
    assert.match(readDraftState(database, longId).body ?? "", /Long id updated/u);
  } finally {
    database.close();
  }
});

test("stale publishing draft clicked interactively when ineligible reopens to ready", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database);
    insertReadyDraft(database, { id: "d1" });
    claimDraft(database, "d1", "lead", 1, BASE_NOW);
    database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = 'raider'").run();

    const discord = createDiscordTransport();
    const reply = await readReply(await clickButton(makeContext(makeEnv(d1), discord.transport, shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000)), "gm", "approve", "d1"));
    assert.equal(reply, "The roster or away notices changed. Ask for a new prep draft.");
    assert.equal(readDraftState(database, "d1").status, "ready");
    assert.equal(readDraftState(database, "d1").approved_by, null);
    assert.equal(discord.calls.length, 0);
  } finally {
    database.close();
  }
});

test("canDecidePrepDraft allows only the active GM and raid leads with valid duties", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    database.prepare(`
      INSERT INTO members (id, display_name, rank, duties, joined_at)
      VALUES
        ('gm', 'GM', 'gm', '[]', '2026-09-01T00:00:00Z'),
        ('officer', 'Officer', 'officer', '["recruitment"]', '2026-09-01T00:00:00Z'),
        ('raider', 'Raider', 'raider', '[]', '2026-09-01T00:00:00Z'),
        ('obj', 'Obj', 'officer', '{"role":"raid_lead"}', '2026-09-01T00:00:00.000Z'),
        ('mixed', 'Mixed', 'officer', '[1, "raid_lead"]', '2026-09-01T00:00:00.000Z'),
        ('bad', 'Bad', 'officer', '{not-json', '2026-09-01T00:00:00.000Z'),
        ('left', 'Left', 'gm', '[]', '2026-09-01T00:00:00.000Z'),
        ('ok', 'Ok', 'officer', '["raid_lead"]', '2026-09-01T00:00:00.000Z')
    `).run();
    database.prepare("UPDATE members SET left_at = '2026-09-02T00:00:00.000Z' WHERE id = 'left'").run();

    for (const id of ["obj", "mixed", "bad", "left", "officer", "raider"]) assert.equal(await runEffect(d1, canDecidePrepDraft(id)), false, id);

    for (const id of ["gm", "ok"]) assert.equal(await runEffect(d1, canDecidePrepDraft(id)), true, id);
  } finally {
    database.close();
  }
});

test("approving a draft without an existing brief posts once and a later approval updates that message", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database, { withPublishedMessages: false });
    insertReadyDraft(database, { id: "d1", body: "First published", bossPlans: '{"Boss One":"Boss one"}', messageId: "600000000000000010" });
    insertReadyDraft(database, { id: "d2", body: "Second published", bossPlans: '{"Boss One":"Boss two"}', messageId: "600000000000000011" });

    const discord = createDiscordTransport();
    const env = makeEnv(d1);
    const firstReply = await readReply(await clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1"));
    assert.match(firstReply, /Approved prep brief:/u);
    assert.equal(discord.posts.length, 2, "one brief post and one boss starter post");

    const secondReply = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(BASE_NOW, 1_000)), "gm", "approve", "d2"));
    assert.match(secondReply, /Approved prep brief:/u);
    assert.equal(discord.posts.length, 2, "second approval patches existing posts instead of duplicating them");
    const briefPost = discord.posts[0];
    assert.ok(briefPost);
    assert.match(discord.messages.get(briefPost.id) ?? "", /Second published/u);
  } finally {
    database.close();
  }
});

test("migration 167 resets pre-existing stuck publishing rows and enforces one publishing draft per raid", () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");

  try {
    const migrationsDir = fileURLToPath(new URL("../../../packages/core/migrations/", import.meta.url));
    const files = readdirSync(migrationsDir).filter(file => file.endsWith(".sql")).sort();
    const migration167 = files.find(file => file.startsWith("167_"));
    assert.ok(migration167, "migration 167 exists");

    for (const file of files) {
      if (file === migration167) break;
      database.exec(readFileSync(join(migrationsDir, file), "utf8"));
    }

    seedFixture(database);
    database.prepare(`
      INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, created_at, updated_at)
      VALUES
        ('stuck-1', 1, 'lead', 'publishing', 'Body one', ?, ?),
        ('stuck-2', 1, 'lead', 'publishing', NULL, ?, ?)
    `).run(BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW);

    database.exec(readFileSync(join(migrationsDir, migration167), "utf8"));

    assert.equal(readDraftState(database, "stuck-1").status, "ready");
    assert.equal(readDraftState(database, "stuck-2").status, "failed");

    database.prepare("UPDATE prep_ai_drafts SET status = 'publishing' WHERE id = 'stuck-1'").run();
    assert.throws(() => {
      database.prepare(`
        INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, created_at, updated_at)
        VALUES ('dup-pub', 1, 'lead', 'publishing', 'Body two', ?, ?)
      `).run(BASE_NOW, BASE_NOW);
    }, /UNIQUE constraint failed/u);
  } finally {
    database.close();
  }
});

const NEW_PREP_CHANNEL_ID = "300000000000000099";

function createPagedDiscordTransport(
  noiseCount: number,
  options: {
    readonly channelId?: string;
    readonly onRequest?: (call: RecordedDiscordCall) => Promise<Response | undefined> | Response | undefined;
  } = {},
) {
  const channelId = options.channelId ?? PREP_CHANNEL_ID;
  const calls: RecordedDiscordCall[] = [];
  const posts: { readonly id: string; readonly url: string; readonly rawBody: string }[] = [];
  const messages = new Map<string, string>();
  const noiseIds = Array.from({ length: noiseCount }, (_, index) => String(800_000_000_000_000_000n + BigInt(index + 1)));
  let nextId = 800_000_000_000_000_000n + BigInt(noiseCount);

  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const parsedUrl = new URL(url);
    const method = init?.method ?? "GET";
    const rawBody = String(init?.body ?? "");
    const call: RecordedDiscordCall = { method, url, rawBody };

    if (options.onRequest !== undefined) {
      const override = await options.onRequest(call);

      if (override !== undefined) {
        calls.push(call);

        return override;
      }
    }

    calls.push(call);

    if (method === "GET" && parsedUrl.pathname === `/api/v10/channels/${channelId}/messages`) {
      const limit = Number(parsedUrl.searchParams.get("limit") ?? "50");
      const before = parsedUrl.searchParams.get("before");
      const after = parsedUrl.searchParams.get("after");

      const toEntry = (id: string) => {
        const posted = posts.find(entry => entry.id === id);

        if (posted === undefined) return { id, channel_id: channelId, author: { id: "9" }, content: "noise" };
        const parsed = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String), embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String }))) }))(JSON.parse(posted.rawBody));

        return { id, channel_id: channelId, author: { id: "100000000000000001" }, content: parsed.content ?? "", embeds: parsed.embeds ?? [] };
      };

      if (after !== null) {
        const filtered = noiseIds.filter(id => BigInt(id) > BigInt(after)).slice(0, limit).reverse();

        return Response.json(filtered.map(toEntry));
      }

      const descending = [...noiseIds].reverse();
      const filtered = before === null ? descending : descending.filter(id => BigInt(id) < BigInt(before));

      return Response.json(filtered.slice(0, limit).map(toEntry));
    }

    const access = method === "GET" ? prepAccess(parsedUrl.pathname, channelId) : undefined;

    if (access) return access;

    if (method === "PATCH") {
      const id = parsedUrl.pathname.split("/").at(-1) ?? "";
      messages.set(id, rawBody);

      return Response.json({ id, channel_id: channelId });
    }

    if (method === "POST" && parsedUrl.pathname === `/api/v10/channels/${channelId}/messages`) {
      nextId += 1n;
      const id = nextId.toString();
      noiseIds.push(id);
      posts.push({ id, url, rawBody });
      messages.set(id, rawBody);

      return Response.json({ id, channel_id: channelId });
    }

    if (method === "POST" && parsedUrl.pathname.endsWith("/threads")) {
      const id = parsedUrl.pathname.split("/").at(-2) ?? "";

      return Response.json({ id });
    }

    return new Response("unexpected", { status: 404 });
  };

  return { calls, posts, messages, transport };
}

function insertBossPostJob(database: DatabaseSync, raidId: number, boss: string, channelId: string, messageId: string): void {
  const id = `preparation:post:boss:${raidId}:${boss}`;

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at, finished_at)
    VALUES (?, ?, 'preparation_post', ?, 'done', 1, ?, ?, ?, ?)
  `).run(
    id,
    id,
    JSON.stringify({ target: "boss", raid_id: raidId, boss, channel_id: channelId, thread_name: `Prep · ${boss}` }),
    `${channelId}:${messageId}`,
    BASE_NOW,
    BASE_NOW,
    BASE_NOW,
  );
}

function writeCalls(calls: readonly RecordedDiscordCall[]): readonly RecordedDiscordCall[] {
  return calls.filter(call => call.method === "POST" || call.method === "PATCH");
}

test("eligibility lost during recent history check blocks POST before send", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedFixture(database, { withPublishedMessages: false });
    database.prepare("DELETE FROM raid_bosses WHERE raid_id = 1").run();
    insertReadyDraft(database, { id: "d1", body: "Ineligible mid-scan" });
    let dropped = false;

    const discord = createPagedDiscordTransport(5, {
      onRequest(call) {
        if (!dropped && call.method === "GET" && call.url.includes("/messages")) {
          dropped = true;
          database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = 'raider'").run();
        }

        return undefined;
      },
    });

    const reply = await readReply(await clickButton(makeContext(makeEnv(d1), discord.transport, BASE_NOW), "lead", "approve", "d1"));
    assert.equal(reply, "The roster or away notices changed. Ask for a new prep draft.");
    assert.equal(discord.posts.length, 0, "POST must be blocked when eligibility changes before send");
    assert.equal(readDraftState(database, "d1").status, "ready");
    assert.equal(requireRow(database, "SELECT COUNT(*) AS count FROM jobs WHERE job_key = 'preparation:post:brief:1'", [], countSchema).count, 0);
  } finally {
    database.close();
  }
});

test("rejects old or mixed brief and boss destinations after DISCORD_PREP_CHANNEL_ID changes without partial edits", async t => {
  await t.test("brief recorded in old channel", async () => {
    const { database, d1 } = openMigratedDatabase();

    try {
      seedFixture(database);
      insertBossPostJob(database, 1, "Boss One", PREP_CHANNEL_ID, BOSS_MESSAGE_ID);
      insertReadyDraft(database, { id: "d1", body: "Should not edit old brief", bossPlans: '{"Boss One":"Should not edit old boss"}' });
      const discord = createPagedDiscordTransport(0, { channelId: NEW_PREP_CHANNEL_ID });
      const env = makeEnv(d1, { DISCORD_PREP_CHANNEL_ID: NEW_PREP_CHANNEL_ID });

      const reply = await readReply(await clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1"));
      assert.match(reply, /Couldn't publish the prep brief/u);
      assert.equal(writeCalls(discord.calls).length, 0, "no brief or boss write may occur");
      assert.equal(discord.calls.some(call => call.url.includes(PREP_CHANNEL_ID)), false, "must not touch old prep channel");
      assert.equal(readDraftState(database, "d1").status, "ready");

      claimDraft(database, "d1", "lead", 2, BASE_NOW);
      const summary = await runEffect(env, recoverPrepDraftApprovals(env, shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000), regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
      assert.deepEqual(summary, { scanned: 1, approved: 0, reopened: 1, deferred: 0, skipped: 0 });
      assert.equal(writeCalls(discord.calls).length, 0);
    } finally {
      database.close();
    }
  });

  await t.test("mixed brief and boss channels across jobs", async () => {
    const { database, d1 } = openMigratedDatabase();

    try {
      seedFixture(database, { withPublishedMessages: false });
      database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Boss Two', 2, 'progress')").run();
      seedBrief(database, NEW_PREP_CHANNEL_ID);
      database.prepare(`
        INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at)
        VALUES (1, 'Boss One', ?, ?, ?, ?), (1, 'Boss Two', ?, ?, ?, ?)
      `).run(BOSS_MESSAGE_ID, BOSS_MESSAGE_ID, BASE_NOW, BASE_NOW, BOSS_TWO_MESSAGE_ID, BOSS_TWO_MESSAGE_ID, BASE_NOW, BASE_NOW);
      insertBossPostJob(database, 1, "Boss One", NEW_PREP_CHANNEL_ID, BOSS_MESSAGE_ID);
      insertBossPostJob(database, 1, "Boss Two", PREP_CHANNEL_ID, BOSS_TWO_MESSAGE_ID);
      insertReadyDraft(database, { id: "d1", body: "Mixed brief", bossPlans: '{"Boss One":"Mixed boss 1","Boss Two":"Mixed boss 2"}' });
      const discord = createPagedDiscordTransport(0, { channelId: NEW_PREP_CHANNEL_ID });
      const env = makeEnv(d1, { DISCORD_PREP_CHANNEL_ID: NEW_PREP_CHANNEL_ID });

      const reply = await readReply(await clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1"));
      assert.match(reply, /Couldn't publish the prep brief/u);
      assert.equal(writeCalls(discord.calls).length, 0, "brief and Boss One must not be patched when Boss Two is in the old channel");
      assert.equal(readDraftState(database, "d1").status, "ready");
    } finally {
      database.close();
    }
  });

  await t.test("legacy boss row missing from new channel", async () => {
    const { database, d1 } = openMigratedDatabase();

    try {
      seedFixture(database, { withPublishedMessages: false });
      seedBrief(database, NEW_PREP_CHANNEL_ID);
      database.prepare(`
        INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at)
        VALUES (1, 'Boss One', ?, ?, ?, ?)
      `).run(BOSS_MESSAGE_ID, BOSS_MESSAGE_ID, BASE_NOW, BASE_NOW);
      insertReadyDraft(database, { id: "d1", body: "Legacy mixed brief", bossPlans: '{"Boss One":"Legacy mixed boss"}' });
      const discord = createPagedDiscordTransport(0, { channelId: NEW_PREP_CHANNEL_ID });
      const env = makeEnv(d1, { DISCORD_PREP_CHANNEL_ID: NEW_PREP_CHANNEL_ID });

      const reply = await readReply(await clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1"));
      assert.match(reply, /Couldn't publish the prep brief/u);
      assert.equal(writeCalls(discord.calls).length, 0, "brief must not be patched when legacy boss message is missing from new channel");
      assert.equal(discord.calls.some(call => call.url.includes(PREP_CHANNEL_ID)), false);
      assert.equal(readDraftState(database, "d1").status, "ready");
    } finally {
      database.close();
    }
  });

  await t.test("started unconfirmed boss job in old channel", async () => {
    const { database, d1 } = openMigratedDatabase();

    try {
      seedFixture(database, { withPublishedMessages: false });
      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
        VALUES ('preparation:post:boss:1:Boss One', 'preparation:post:boss:1:Boss One', 'preparation_post', ?, 'posting', 1, ?, ?)
      `).run(
        JSON.stringify({ target: "boss", raid_id: 1, boss: "Boss One", channel_id: PREP_CHANNEL_ID, thread_name: "Prep · Boss One" }),
        BASE_NOW,
        BASE_NOW,
      );
      database.prepare(`
        INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at)
        VALUES ('preparation:post:boss:1:Boss One', ?, 'attempt', ?)
      `).run(PREP_CHANNEL_ID, BASE_NOW);
      insertReadyDraft(database, { id: "d1", body: "Blocked by old started boss" });
      const discord = createPagedDiscordTransport(0, { channelId: NEW_PREP_CHANNEL_ID });
      const env = makeEnv(d1, { DISCORD_PREP_CHANNEL_ID: NEW_PREP_CHANNEL_ID });

      const reply = await readReply(await clickButton(makeContext(env, discord.transport, BASE_NOW), "lead", "approve", "d1"));
      assert.match(reply, /Couldn't publish the prep brief/u);
      assert.equal(writeCalls(discord.calls).length, 0);
      assert.equal(requireRow(database, "SELECT COUNT(*) AS count FROM prep_briefs WHERE raid_id = 1", [], countSchema).count, 0);
    } finally {
      database.close();
    }
  });

  await t.test("standalone regeneration blocks missing boss when brief is in old channel", async () => {
    const { database, d1 } = openMigratedDatabase();

    try {
      seedFixture(database, { withPublishedMessages: false });
      database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES ('g1', 'Guide', 'site', 'public', 'g1.md')").run();
      seedBrief(database, PREP_CHANNEL_ID);
      const discord = createPagedDiscordTransport(0, { channelId: NEW_PREP_CHANNEL_ID });

      const env: WithDb<PrepDraftApprovalEnv> = {
        ...makeEnv(d1, { DISCORD_PREP_CHANNEL_ID: NEW_PREP_CHANNEL_ID }),
        FILES: { async get() { return { async text() { return "Guide text."; } }; } },
      };

      await assert.rejects(
        runEffect(env, regenerateBrief(env, "lead", { id: 1, instance: "Hyjal Summit", title: "Hyjal", starts_at: "2026-12-13T02:00:00.000Z" }, BASE_NOW, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()))),
        { name: "PreparationPostUnconfirmedError" },
      );
      assert.equal(writeCalls(discord.calls).length, 0);
    } finally {
      database.close();
    }
  });

  await t.test("unstarted job in old channel allows posting in new channel", async () => {
    const { database, d1 } = openMigratedDatabase();

    try {
      seedFixture(database, { withPublishedMessages: false });
      database.prepare("DELETE FROM raid_bosses WHERE raid_id = 1").run();
      database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES ('g1', 'Guide', 'site', 'public', 'g1.md')").run();
      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
        VALUES ('preparation:post:brief:1', 'preparation:post:brief:1', 'preparation_post', ?, 'created', 1, ?, ?)
      `).run(
        JSON.stringify({ target: "brief", raid_id: 1, channel_id: PREP_CHANNEL_ID, doc_links: [] }),
        BASE_NOW,
        BASE_NOW,
      );
      const discord = createPagedDiscordTransport(0, { channelId: NEW_PREP_CHANNEL_ID });

      const env: WithDb<PrepDraftApprovalEnv> = {
        ...makeEnv(d1, { DISCORD_PREP_CHANNEL_ID: NEW_PREP_CHANNEL_ID }),
        FILES: { async get() { return { async text() { return "Guide text."; } }; } },
      };

      const url = await runEffect(env, regenerateBrief(env, "lead", { id: 1, instance: "Hyjal Summit", title: "Hyjal", starts_at: "2026-12-13T02:00:00.000Z" }, BASE_NOW, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
      assert.ok(url?.includes(`/${NEW_PREP_CHANNEL_ID}/`));
      assert.equal(discord.posts.length, 1);
      assert.equal(discord.calls.some(call => call.url.includes(PREP_CHANNEL_ID)), false);
    } finally {
      database.close();
    }
  });
});

const startedApprovalPayloadSchema = Schema.Struct({
  approval: Schema.Struct({
    draft_id: Schema.String,
    revision: Schema.Finite,
    attempt: Schema.Finite,
    approved_by: Schema.String,
  }),
});

function threadCalls(calls: readonly RecordedDiscordCall[]): readonly RecordedDiscordCall[] {
  return calls.filter(call => call.method === "POST" && call.url.endsWith("/threads"));
}

test("started approval post preserves provenance across receipt and ambiguous starter", async t => {
  for (const mode of ["receipt", "ambiguous"] as const) {
    await t.test(mode, async () => {
      const { database, d1 } = openMigratedDatabase();
      t.after(() => database.close());
      seedFixture(database, { withPublishedMessages: false });
      seedBrief(database, PREP_CHANNEL_ID);
      insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Boss plan v1"}' });

      const discord = createPagedDiscordTransport(2, {
        onRequest(call) {
          if (mode === "receipt" && call.method === "POST" && call.url.endsWith("/threads")) {
            return Response.json({ message: "upstream failure" }, { status: 500 });
          }

          return undefined;
        },
      });

      const transport: typeof fetch = async (input, init) => {
        const response = await discord.transport(input, init);
        const url = input instanceof Request ? input.url : String(input);

        if (mode === "ambiguous" && init?.method === "POST" && url.endsWith(`/channels/${PREP_CHANNEL_ID}/messages`)) {
          throw new TypeError("socket closed after accept");
        }

        return response;
      };

      const env = makeEnv(d1);
      await clickButton(makeContext(env, transport, BASE_NOW), "lead", "approve", "d1");
      assert.equal(discord.posts.length, 1);
      const starterId = discord.posts[0]?.id;
      assert.ok(starterId);

      const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:boss:1:Boss One") })));
      assert.ok(job);
      assert.doesNotMatch(job.payload, /pending_message|Boss plan v1/u);
      const parsed = Schema.decodeUnknownSync(startedApprovalPayloadSchema)(JSON.parse(job.payload));
      assert.deepEqual(parsed.approval, { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" });

      if (mode === "receipt") {
        assert.equal(job.result_ref, `${PREP_CHANNEL_ID}:${starterId}`);
        assert.equal(
          requireRow(database, "SELECT COUNT(*) AS count FROM post_once_attempts WHERE job_key = 'preparation:post:boss:1:Boss One'", [], countSchema).count,
          0,
        );
      } else {
        assert.equal(job.result_ref, null);
        assert.equal(job.state, "posting");
        assert.equal(
          requireRow(database, "SELECT COUNT(*) AS count FROM post_once_attempts WHERE job_key = 'preparation:post:boss:1:Boss One' AND origin = 'attempt'", [], countSchema).count,
          1,
        );
      }
    });
  }
});

test("revoked, obsolete, ineligible, or cancelled approval never writes after receipt or ambiguous starter", async t => {
  const cases = ["revoke", "discard", "edit", "ineligible", "cancel"] as const;

  for (const invalidate of cases) {
    for (const hasReceipt of [true, false] as const) {
      await t.test(`${invalidate} (${hasReceipt ? "receipt" : "ambiguous"})`, async () => {
        const { database, d1 } = openMigratedDatabase();
        t.after(() => database.close());
        seedFixture(database, { withPublishedMessages: false });
        seedBrief(database, PREP_CHANNEL_ID);
        insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Boss plan v1"}' });
        claimDraft(database, "d1", "lead", 1, BASE_NOW);

        const jobId = "preparation:post:boss:1:Boss One";
        const head = "800000000000000001";
        const starterId = "800000000000000002";

        const payload = {
          target: "boss",
          raid_id: 1,
          boss: "Boss One",
          channel_id: PREP_CHANNEL_ID,
          thread_name: "Prep · Boss One · Hyjal",
          approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" },
        };

        database.prepare(`
          INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
          VALUES (?, ?, 'preparation_post', ?, 'posting', ?, ?, ?, ?)
        `).run(jobId, jobId, JSON.stringify(payload), MAX_JOB_ATTEMPTS - 1, hasReceipt ? `${PREP_CHANNEL_ID}:${starterId}` : null, BASE_NOW, BASE_NOW);

        if (!hasReceipt) {
          database.prepare(`
            INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at)
            VALUES (?, ?, ?, 'attempt', ?)
          `).run(jobId, PREP_CHANNEL_ID, head, BASE_NOW);
        }

        if (invalidate === "revoke") database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();
        else if (invalidate === "discard") database.prepare("UPDATE prep_ai_drafts SET status = 'discarded' WHERE id = 'd1'").run();
        else if (invalidate === "edit") database.prepare("UPDATE prep_ai_drafts SET revision = 2, status = 'ready' WHERE id = 'd1'").run();
        else if (invalidate === "ineligible") database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES ('raider', '2026-12-12', '2026-12-13', 'travel', ?)").run(BASE_NOW);
        else database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

        const calls: RecordedDiscordCall[] = [];
        const queued: string[] = [];

        const transport: typeof fetch = async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          calls.push({ method: init?.method ?? "GET", url, rawBody: String(init?.body ?? "") });
          const marked = withHiddenMarker({ content: "Boss plan v1" }, "tiger-team:job:preparation:post:boss:1:Boss One").content ?? "";

          if ((init?.method ?? "GET") === "GET") {
            return Response.json([{ id: starterId, channel_id: PREP_CHANNEL_ID, author: { id: "100000000000000001" }, content: marked }]);
          }

          return Response.json({ id: starterId, channel_id: PREP_CHANNEL_ID });
        };

        const env: WithDb<PrepDraftApprovalEnv> = { ...makeEnv(d1), JOBS: { async send({ id }) { queued.push(id); } } };
        const t1 = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
        const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
        assert.ok(job);

        assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
        await runEffect(env, runPreparationMaintenance(env, t1, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

        assert.equal(writeCalls(calls).length, 0, "no Discord writes may occur");
        assert.deepEqual(queued, []);
        assert.equal(requireRow(database, "SELECT COUNT(*) AS count FROM prep_boss_threads WHERE raid_id = 1", [], countSchema).count, 0);

        const saved = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
        assert.ok(saved, "uncertain receipt must not be discarded");
        assert.equal(saved.state, "failed");
        assert.equal(saved.result_ref, hasReceipt ? `${PREP_CHANNEL_ID}:${starterId}` : null);
        assert.deepEqual(JSON.parse(saved.payload), payload);
        assert.match(saved.error ?? "", invalidate === "cancel" ? /cancelled/iu : /approval/iu);
        assert.ok(botLogCount(database, `prep-post-stopped:${jobId}:`) >= 1);
      });
    }
  }
});

test("interactive revocation between starter POST and thread creation fails the post job without creating a thread", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedFixture(database, { withPublishedMessages: false });
  seedBrief(database, PREP_CHANNEL_ID);
  insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Boss plan v1"}' });
  const discord = createPagedDiscordTransport(2);
  let revoked = false;

  const transport: typeof fetch = async (input, init) => {
    const response = await discord.transport(input, init);
    const url = input instanceof Request ? input.url : String(input);

    if (!revoked && init?.method === "POST" && url.endsWith(`/channels/${PREP_CHANNEL_ID}/messages`)) {
      revoked = true;
      database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();
    }

    return response;
  };

  const env = makeEnv(d1);
  const reply = await readReply(await clickButton(makeContext(env, transport, BASE_NOW), "lead", "approve", "d1"));
  assert.equal(reply, "Only the Raid Lead or GM can approve or discard a prep draft.");
  assert.equal(discord.posts.length, 1);
  assert.deepEqual(threadCalls(discord.calls), []);
  assert.equal(readDraftState(database, "d1").status, "ready");

  const starterId = discord.posts[0]?.id;
  assert.ok(starterId);
  const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:boss:1:Boss One") })));
  assert.ok(job);
  assert.equal(job.state, "failed");
  assert.equal(job.result_ref, `${PREP_CHANNEL_ID}:${starterId}`);
  assert.deepEqual(Schema.decodeUnknownSync(startedApprovalPayloadSchema)(JSON.parse(job.payload)).approval, { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" });

  const callsBefore = discord.calls.length;
  await assert.rejects(
    runEffect(env, regenerateBrief(
      env,
      "lead",
      { id: 1, instance: "Hyjal Summit", title: "Hyjal", starts_at: "2026-12-13T02:00:00.000Z" },
      shiftIso(BASE_NOW, 1_000),
      withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()),
      { body: "Brief v1", bossPlans: { "Boss One": "Boss plan v1" }, approval: { draftId: "d1", raidId: 1, revision: 1, attempt: 1, approvedBy: "lead" } },)),
    { name: "LostApprovalClaimError" },
  );
  assert.equal(writeCalls(discord.calls.slice(callsBefore)).length, 0);
});

test("legitimate resumed approval reconciles provenance and valid retry after receipt reuses starter without duplicating", async t => {
  await t.test("stray queue delivery defers to active resumed claim and maintenance finishes once", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedFixture(database, { withPublishedMessages: false });
    seedBrief(database, PREP_CHANNEL_ID);
    insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Boss plan v1"}' });
    claimDraft(database, "d1", "lead", 2, BASE_NOW);

    const jobId = "preparation:post:boss:1:Boss One";
    const starterId = "800000000000000005";

    seedBossReceipt(database, jobId, starterId, "posting", { approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" } });

    const discord = createPagedDiscordTransport(2);
    const queued: string[] = [];
    const env: WithDb<PrepDraftApprovalEnv> = { ...makeEnv(d1), JOBS: { async send({ id }) { queued.push(id); } } };
    const staleJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
    assert.ok(staleJob);

    assert.equal(await runEffect(env, processPreparationJob(staleJob, env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()))), true);
    assert.equal(writeCalls(discord.calls).length, 0);
    assert.equal((await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId }))))?.attempts, 1);

    const t1 = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
    await runEffect(env, runPreparationMaintenance(env, t1, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(queued, []);
    assert.equal(discord.posts.length, 0, "must not repeat the starter message");
    assert.equal(threadCalls(discord.calls).length, 1);
    assert.equal(readDraftState(database, "d1").status, "approved");

    const doneJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
    assert.ok(doneJob);
    assert.equal(doneJob.state, "done");
    assert.equal(doneJob.result_ref, `${PREP_CHANNEL_ID}:${starterId}`);
    assert.deepEqual(Schema.decodeUnknownSync(startedApprovalPayloadSchema)(JSON.parse(doneJob.payload)).approval, { draft_id: "d1", revision: 1, attempt: 3, approved_by: "lead" });
  });

  await t.test("GM re-approval after revocation reuses saved receipt and patches updated boss plan", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedFixture(database, { withPublishedMessages: false });
    seedBrief(database, PREP_CHANNEL_ID);
    insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Old boss plan"}' });
    insertReadyDraft(database, { id: "d2", body: "Brief v2", bossPlans: '{"Boss One":"GM approved boss plan"}', messageId: "600000000000000011" });
    database.prepare("UPDATE prep_ai_drafts SET status = 'discarded' WHERE id = 'd1'").run();

    const jobId = "preparation:post:boss:1:Boss One";
    const starterId = "800000000000000009";

    seedBossReceipt(database, jobId, starterId, "failed", { approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" } });

    const discord = createPagedDiscordTransport(2);
    const env = makeEnv(d1);
    const reply = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(BASE_NOW, 1_000)), "gm", "approve", "d2"));
    assert.match(reply, /Approved prep brief:/u);
    assert.equal(discord.posts.length, 0, "must reuse saved starter without reposting");
    assert.equal(threadCalls(discord.calls).length, 1);
    assert.match(discord.messages.get(starterId) ?? "", /GM approved boss plan/u);
    assert.equal(readDraftState(database, "d2").status, "approved");

    const doneJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
    assert.ok(doneJob);
    assert.deepEqual(Schema.decodeUnknownSync(startedApprovalPayloadSchema)(JSON.parse(doneJob.payload)).approval, { draft_id: "d2", revision: 1, attempt: 1, approved_by: "gm" });
  });

  await t.test("valid retry after ambiguous starter adopts posted message without duplicating", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedFixture(database, { withPublishedMessages: false });
    seedBrief(database, PREP_CHANNEL_ID);
    insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Boss plan v1"}' });
    const discord = createPagedDiscordTransport(2);
    let dropNext = true;

    const flaky: typeof fetch = async (input, init) => {
      const response = await discord.transport(input, init);
      const url = input instanceof Request ? input.url : String(input);

      if (dropNext && init?.method === "POST" && url.endsWith(`/channels/${PREP_CHANNEL_ID}/messages`)) {
        dropNext = false;
        throw new TypeError("connection reset");
      }

      return response;
    };

    const env = makeEnv(d1);
    await clickButton(makeContext(env, flaky, BASE_NOW), "lead", "approve", "d1");
    assert.equal(discord.posts.length, 1);
    const starterId = discord.posts[0]?.id;
    assert.ok(starterId);

    database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();
    const t1 = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
    await runEffect(env, runPreparationMaintenance(env, t1, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.equal(threadCalls(discord.calls).length, 0);
    const failedJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:boss:1:Boss One") })));
    assert.ok(failedJob);
    assert.equal(failedJob.state, "failed");

    const reply = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(t1, 1_000)), "gm", "approve", "d1"));
    assert.match(reply, /Approved prep brief:/u);
    assert.equal(discord.posts.length, 1);
    assert.equal(threadCalls(discord.calls).length, 1);
    assert.equal(readDraftState(database, "d1").status, "approved");
  });

  await t.test("paused forward scan on approval post preserves approval and skips queue enqueue", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedFixture(database, { withPublishedMessages: false });
    seedBrief(database, PREP_CHANNEL_ID);
    insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Boss plan v1"}' });
    claimDraft(database, "d1", "lead", 1, BASE_NOW);

    const jobId = "preparation:post:boss:1:Boss One";

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES (?, ?, 'preparation_post', ?, 'posting', 1, ?, ?)
    `).run(
      jobId,
      jobId,
      JSON.stringify({
        target: "boss",
        raid_id: 1,
        boss: "Boss One",
        channel_id: PREP_CHANNEL_ID,
        thread_name: "Prep · Boss One · Hyjal",
        approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" },
      }),
      BASE_NOW,
      BASE_NOW,
    );
    database.prepare(`
      INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at)
      VALUES (?, ?, '800000000000000000', 'attempt', ?)
    `).run(jobId, PREP_CHANNEL_ID, BASE_NOW);

    const discord = createPagedDiscordTransport(1_050);
    const queued: string[] = [];
    const env: WithDb<PrepDraftApprovalEnv> = { ...makeEnv(d1), JOBS: { async send({ id }) { queued.push(id); } } };
    const t1 = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);

    const summary = await runEffect(env, recoverPrepDraftApprovals(env, t1, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
    assert.deepEqual(summary, { scanned: 1, approved: 0, reopened: 0, deferred: 1, skipped: 0 });
    assert.deepEqual(queued, []);
    const paused = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
    assert.ok(paused);
    const parsed = Schema.decodeUnknownSync(startedApprovalPayloadSchema)(JSON.parse(paused.payload));
    const attempt = database.prepare("SELECT scan_after FROM post_once_attempts WHERE job_key = ? AND channel_id = ?").get(jobId, PREP_CHANNEL_ID);
    assert.ok(attempt?.["scan_after"]);
    assert.deepEqual(parsed.approval, { draft_id: "d1", revision: 1, attempt: 2, approved_by: "lead" });
  });
});

test("prior payload without approval stops without Discord writes and allows explicit GM reauthorization", async t => {
  for (const hasReceipt of [true, false] as const) {
    await t.test(hasReceipt ? "saved starter receipt" : "ambiguous starter", async () => {
      const { database, d1 } = openMigratedDatabase();
      t.after(() => database.close());
      seedFixture(database, { withPublishedMessages: false });
      database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES ('g1', 'Guide', 'site', 'public', 'g1.md')").run();
      seedBrief(database, PREP_CHANNEL_ID);
      insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"GM reauthorized boss plan"}' });
      claimDraft(database, "d1", "lead", 1, BASE_NOW);
      database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();

      const jobId = "preparation:post:boss:1:Boss One";
      const head = "800000000000000001";
      const starterId = "800000000000000002";

      const payload = {
        target: "boss",
        raid_id: 1,
        boss: "Boss One",
        channel_id: PREP_CHANNEL_ID,
        thread_name: "Prep · Boss One · Hyjal",
      };

      database.prepare(`
        INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
        VALUES (?, ?, 'preparation_post', ?, 'posting', ?, ?, ?, ?)
      `).run(jobId, jobId, JSON.stringify(payload), MAX_JOB_ATTEMPTS - 1, hasReceipt ? `${PREP_CHANNEL_ID}:${starterId}` : null, BASE_NOW, BASE_NOW);

      if (!hasReceipt) {
        database.prepare(`
          INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at)
          VALUES (?, ?, ?, 'attempt', ?)
        `).run(jobId, PREP_CHANNEL_ID, head, BASE_NOW);
      }

      const calls: RecordedDiscordCall[] = [];
      const queued: string[] = [];
      const patchedBodies = new Map<string, string>();
      const marked = withHiddenMarker({ content: "Old boss plan" }, "tiger-team:job:preparation:post:boss:1:Boss One").content ?? "";

      const transport: typeof fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? "GET";
        const rawBody = String(init?.body ?? "");
        calls.push({ method, url, rawBody });

        if (method === "GET") {
          return Response.json([{ id: starterId, channel_id: PREP_CHANNEL_ID, author: { id: "100000000000000001" }, content: marked }]);
        }

        if (method === "PATCH") {
          patchedBodies.set(url.slice(url.lastIndexOf("/") + 1), rawBody);
        }

        return Response.json({ id: starterId, channel_id: PREP_CHANNEL_ID });
      };

      const env: WithDb<PrepDraftApprovalEnv> = {
        ...makeEnv(d1),
        JOBS: { async send({ id }) { queued.push(id); } },
        FILES: { async get() { return { async text() { return "Guide text."; } }; } },
      };

      const t1 = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
      const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
      assert.ok(job);

      assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
      await runEffect(env, runPreparationMaintenance(env, t1, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

      assert.equal(writeCalls(calls).length, 0, "no Discord writes may occur without provenance");
      assert.deepEqual(queued, []);
      assert.equal(requireRow(database, "SELECT COUNT(*) AS count FROM prep_boss_threads WHERE raid_id = 1", [], countSchema).count, 0);
      assert.equal(readDraftState(database, "d1").status, "ready");

      const saved = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
      assert.ok(saved, "receipt must be kept");
      assert.equal(saved.state, "failed");
      assert.equal(saved.attempts, MAX_JOB_ATTEMPTS);
      assert.equal(saved.result_ref, hasReceipt ? `${PREP_CHANNEL_ID}:${starterId}` : null);
      assert.deepEqual(JSON.parse(saved.payload), payload);
      assert.match(saved.error ?? "", /unknown/iu);
      assert.match(saved.error ?? "", /owner/iu);
      assert.doesNotMatch(saved.error ?? "", /invalid|cancelled|approval/iu);
      assert.ok(botLogCount(database, `prep-post-stopped:${jobId}:`) >= 1);

      await assert.rejects(
        runEffect(env, regenerateBrief(
          env,
          "lead",
          { id: 1, instance: "Hyjal Summit", title: "Hyjal", starts_at: "2026-12-13T02:00:00.000Z" },
          shiftIso(t1, 1_000),
          withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),)),
        { name: "PreparationPostUnconfirmedError" },
      );
      assert.equal(writeCalls(calls).length, 0, "revoked raid lead cannot adopt unknown-owner receipt via standalone regeneration");

      const reply = await readReply(await clickButton(makeContext(env, transport, shiftIso(t1, 2_000)), "gm", "approve", "d1"));
      assert.match(reply, /Approved prep brief:/u);
      assert.equal(calls.filter(call => call.method === "POST" && call.url.endsWith(`/channels/${PREP_CHANNEL_ID}/messages`)).length, 0);
      assert.equal(threadCalls(calls).length, 1);
      assert.match(patchedBodies.get(starterId) ?? "", /GM reauthorized boss plan/u);
      assert.equal(readDraftState(database, "d1").status, "approved");

      const doneJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
      assert.ok(doneJob);
      assert.equal(doneJob.state, "done");
      assert.equal(doneJob.result_ref, `${PREP_CHANNEL_ID}:${starterId}`);
      assert.deepEqual(Schema.decodeUnknownSync(startedApprovalPayloadSchema)(JSON.parse(doneJob.payload)).approval, { draft_id: "d1", revision: 1, attempt: 3, approved_by: "gm" });
    });
  }

  await t.test("maintenance settles stripped-approval receipt without enqueueing", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedFixture(database, { withPublishedMessages: false });
    seedBrief(database, PREP_CHANNEL_ID);
    insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Boss plan v1"}' });
    claimDraft(database, "d1", "lead", 1, BASE_NOW);
    database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();

    const jobId = "preparation:post:boss:1:Boss One";
    const starterId = "800000000000000003";

    const payload = {
      target: "boss",
      raid_id: 1,
      boss: "Boss One",
      channel_id: PREP_CHANNEL_ID,
      thread_name: "Prep · Boss One · Hyjal",
    };

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
      VALUES (?, ?, 'preparation_post', ?, 'posting', ?, ?, ?, ?)
    `).run(jobId, jobId, JSON.stringify(payload), MAX_JOB_ATTEMPTS - 1, `${PREP_CHANNEL_ID}:${starterId}`, BASE_NOW, BASE_NOW);

    const calls: RecordedDiscordCall[] = [];
    const queued: string[] = [];
    const env: WithDb<PrepDraftApprovalEnv> = { ...makeEnv(d1), JOBS: { async send({ id }) { queued.push(id); } } };

    const transport: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push({ method: init?.method ?? "GET", url, rawBody: String(init?.body ?? "") });

      return Response.json({ id: starterId, channel_id: PREP_CHANNEL_ID });
    };

    await runEffect(env, runPreparationMaintenance(env, shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.deepEqual(queued, []);
    assert.equal(writeCalls(calls).length, 0);
    assert.equal(readDraftState(database, "d1").status, "ready");
    const saved = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
    assert.ok(saved);
    assert.equal(saved.state, "failed");
    assert.equal(saved.result_ref, `${PREP_CHANNEL_ID}:${starterId}`);
    assert.match(saved.error ?? "", /unknown/iu);
    assert.deepEqual(JSON.parse(saved.payload), payload);
  });

  await t.test("GM approval over failed standalone boss receipt drops actor_id and records approval", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedFixture(database, { withPublishedMessages: false });
    seedBrief(database, PREP_CHANNEL_ID);
    insertReadyDraft(database, { id: "d1", body: "Brief v1", bossPlans: '{"Boss One":"Approved over standalone"}' });

    const jobId = "preparation:post:boss:1:Boss One";
    const starterId = "800000000000000004";

    seedBossReceipt(database, jobId, starterId, "failed", { actor_id: "lead" });

    const discord = createPagedDiscordTransport(2);
    const reply = await readReply(await clickButton(makeContext(makeEnv(d1), discord.transport, shiftIso(BASE_NOW, 1_000)), "gm", "approve", "d1"));
    assert.match(reply, /Approved prep brief:/u);
    assert.equal(discord.posts.length, 0);
    assert.equal(threadCalls(discord.calls).length, 1);
    assert.match(discord.messages.get(starterId) ?? "", /Approved over standalone/u);

    const doneJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
    assert.ok(doneJob);
    assert.equal(doneJob.state, "done");
    assert.doesNotMatch(doneJob.payload, /actor_id/u);
    const parsed = Schema.decodeUnknownSync(startedApprovalPayloadSchema)(JSON.parse(doneJob.payload));
    assert.deepEqual(parsed.approval, { draft_id: "d1", revision: 1, attempt: 1, approved_by: "gm" });
  });
});

test("assertPrepDraftApprovalActive and isPrepDraftApprovalActive share allowNewerAttempt behavior", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedFixture(database);
  insertReadyDraft(database, { id: "d1", body: "Brief v1" });
  claimDraft(database, "d1", "lead", 2, BASE_NOW);

  const staleRef = { draftId: "d1", raidId: 1, revision: 1, attempt: 1, approvedBy: "lead" };

  await assert.rejects(runEffect(d1, assertPrepDraftApprovalActive(staleRef)), { name: "LostApprovalClaimError" });
  assert.equal(await runEffect(d1, isPrepDraftApprovalActive(staleRef)), false);

  await assert.doesNotReject(runEffect(d1, assertPrepDraftApprovalActive(staleRef, { allowNewerAttempt: true })));
  assert.equal(await runEffect(d1, isPrepDraftApprovalActive(staleRef, { allowNewerAttempt: true })), true);

  database.prepare("UPDATE members SET duties = '[]' WHERE id = 'lead'").run();
  await assert.rejects(runEffect(d1, assertPrepDraftApprovalActive(staleRef, { allowNewerAttempt: true })), { name: "ApprovalAuthorityRevokedError" });
  assert.equal(await runEffect(d1, isPrepDraftApprovalActive(staleRef, { allowNewerAttempt: true })), false);
});

test("Approve refuses a plan whose third boss duty the preview does not show, until the notes are shortened", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const [first] = editablePlan().bosses;
  assert.ok(first);
  const notes = Array.from({ length: 7 }, () => "n".repeat(280)).join("\n");
  const plan: PrepPlan = { bosses: ["Boss One", "Boss Two", "Boss Three"].map(boss => ({ ...first, boss, notes })), removed: [] };
  seedDuties(database, "d1", plan);
  const discord = createDiscordTransport();
  const ctx = makeContext(makeEnv(d1), discord.transport, BASE_NOW);

  assert.match(await readReply(await clickButton(ctx, "lead", "approve", "d1")), /too long to post in full/u);
  assert.equal(readDraftState(database, "d1").status, "ready");
  assert.equal(discord.messages.has(BRIEF_MESSAGE_ID), false);
  assert.equal(discord.messages.has(BOSS_MESSAGE_ID), false);

  database.prepare("UPDATE prep_ai_drafts SET boss_plans = ? WHERE id = 'd1'").run(JSON.stringify({ ...plan, bosses: plan.bosses.map(boss => ({ ...boss, notes: "Short." })) }));
  assert.match(await readReply(await clickButton(ctx, "lead", "approve", "d1")), /Approved/u);
});

test("Approve on a card that could not be refreshed does not publish the unseen edit", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedDuties(database, "d1");
  let cardDown = true;

  const discord = createDiscordTransport(call => cardDown && call.method === "PATCH" && call.url.endsWith(`/messages/${DRAFT_MESSAGE_ID}`) ? new Response("{}", { status: 500 }) : undefined);
  const ctx = makeContext(makeEnv(d1), discord.transport, BASE_NOW);

  assert.match(await submitEditModal(ctx, "lead-2", (await notesModal(ctx, "d1")).data.custom_id, "Unseen text"), /saved/u);
  assert.equal(discord.messages.has(DRAFT_MESSAGE_ID), false, "the card still shows the first text");
  cardDown = false;
  assert.match(await readReply(await clickButton(ctx, "lead", "pub", "d1_1")), /changed while you approved it/u);
  assert.match(await readReply(await clickButton(ctx, "lead", "approve", "d1")), /changed while you approved it/u);
  assert.equal(readDraftState(database, "d1").status, "ready");
  assert.equal(discord.messages.has(BRIEF_MESSAGE_ID), false);

  const card = Schema.decodeUnknownSync(cardSchema)(JSON.parse(discord.messages.get(DRAFT_MESSAGE_ID) ?? "{}"));
  const approve = card.components[0]?.components.find(button => button.label === "Approve");
  assert.match(card.embeds[0]?.description ?? "", /Unseen text/u, "the refusal shows the latest text");
  assert.ok(approve);
  assert.match(await readReply(await pick(ctx, approve.custom_id)), /Approved/u);
  assert.match(discord.messages.get(BRIEF_MESSAGE_ID) ?? "", /Unseen text/u);
});

async function stallOldApproval(t: TestContext, stopAt: number): Promise<"stalled" | "finished"> {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedFixture(database);
  insertReadyDraft(database, { id: "d1", body: "Old plan", bossPlans: '{"Boss One":"Boss old"}' });
  insertReadyDraft(database, { id: "d2", body: "New plan", bossPlans: '{"Boss One":"Boss new"}', messageId: "600000000000000002" });
  const discord = createDiscordTransport();
  const stalled = deferred();
  const release = deferred();
  let steps: number | null = null;

  const step = async (query: string) => {
    if (steps !== null && (steps += 1) === stopAt) {
      stalled.resolve();
      await release.promise;
    }

    if (query.includes("SET status = 'publishing'")) steps ??= 0;
  };

  const stalling = wrapDatabase(d1, (query, statement) => interceptStatement(statement, {
    beforeRun: () => step(query),
    beforeFirst: () => step(query),
    beforeAll: () => step(query),
  }));

  const old = clickButton(makeContext(makeEnv(stalling), discord.transport, BASE_NOW), "lead", "approve", "d1");

  if (await Promise.race([stalled.promise.then(() => "stalled" as const), old.then(() => "finished" as const)]) === "finished") return "finished";
  const env = makeEnv(d1);
  const later = shiftIso(BASE_NOW, PREP_APPROVAL_LEASE_MS + 1_000);
  await runEffect(env, recoverPrepDraftApprovals(env, later, regenerateBrief, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit())));
  const newer = await readReply(await clickButton(makeContext(env, discord.transport, shiftIso(later, 1_000)), "lead-2", "approve", "d2"));
  release.resolve();
  await old;

  if (newer.startsWith("Approved")) {
    assert.match(discord.messages.get(BRIEF_MESSAGE_ID) ?? "", /New plan/u, `brief after a stall at database step ${stopAt}`);
    assert.match(discord.messages.get(BOSS_MESSAGE_ID) ?? "", /Boss new/u, `boss post after a stall at database step ${stopAt}`);
  }

  return "stalled";
}

test("an old approval that stalls at any database step cannot replace the newer brief after recovery", async t => {
  let stopAt = 1;

  while (await stallOldApproval(t, stopAt) === "stalled") stopAt += 1;
  assert.ok(stopAt > 20, `the sweep reached ${stopAt} steps`);
});

test("Approve refuses boss notes, sources and bosses with no duty that a post would cut", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const [first] = editablePlan().bosses;
  assert.ok(first);
  const notes = Array.from({ length: 7 }, () => "n".repeat(280)).join("\n");
  const noDuty = ["Boss Two", "Boss Three"].map(boss => ({ boss, assignments: [], notes, sources: [] }));
  const sources = Array.from({ length: 8 }, (_, index) => `https://example.com/${index}/${"s".repeat(250)}`);
  seedDuties(database, "d1", { bosses: [first, ...noDuty], removed: [] });
  insertReadyDraft(database, { id: "d2", bossPlans: JSON.stringify({ bosses: [{ ...first, sources }], removed: [] }) });
  const discord = createDiscordTransport();
  const ctx = makeContext(makeEnv(d1), discord.transport, BASE_NOW);

  for (const id of ["d1", "d2"]) {
    assert.match(await readReply(await clickButton(ctx, "lead", "approve", id)), /too long to post in full/u);
    assert.equal(readDraftState(database, id).status, "ready");
  }

  assert.equal(discord.messages.has(BRIEF_MESSAGE_ID), false);
  assert.equal(discord.messages.has(BOSS_MESSAGE_ID), false);
});
