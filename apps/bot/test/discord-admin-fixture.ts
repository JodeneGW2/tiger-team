import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "../../../packages/core/src/schema.ts";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { approveDiscordAdminPlan, prepareDiscordUndo, processDiscordAdminJob, queueApply } from "../src/discord-admin.ts";
import { accessOperationSchema, discordAdminOperationSchema } from "../src/discord-admin-operations.ts";
import { resolveDiscordAdmin } from "../src/discord-admin-plan.ts";
import { AdminPlanError } from "../src/discord-admin-http.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { PROD_VARS } from "../prod-vars.ts";
import type { Env } from "../src/index.ts";
import fake from "./fake-discord/api.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect } from "./run-effect.ts";

const decodeResponseOperationsOption = Schema.decodeUnknownOption(looseStruct({ operations: Schema.optional(Schema.Array(Schema.Unknown)) }));

const decodeOperationListOption = Schema.decodeUnknownOption(Schema.Array(Schema.Union([discordAdminOperationSchema, accessOperationSchema])), strictFields);

export const NOW = "2026-10-05T02:00:00.000Z";

export const OFFICER = "400000000000000001";

export const MEMBER = "400000000000000002";

export const REQUEST = "500000000000000001";

export const CHANNEL = "820000000000000000";

const SECRET = "synthetic-admin-mention-secret";

export const access = { kind: "channel_permissions", channels: ["general", "raid"], roles: ["Founding Member", "Trial", "Member"], permissions: ["view", "send", "history"], mode: "allow" } as const;

export interface ModelAnswer { readonly response: unknown }

export function fixture(operation: ModelAnswer = { response: access }, rankMap: string = PROD_VARS.DISCORD_RANK_ROLE_IDS, roster: "trial" | "absent" = "trial") {
  const { database, d1 } = openMigratedDatabase();
  const fakeDb = new DatabaseSync(":memory:");
  fakeDb.exec(readFileSync(new URL("./fake-discord/migrations/0001_calls.sql", import.meta.url), "utf8"));
  fakeDb.prepare("INSERT INTO state(key, value) VALUES ('admin_guild', ?)").run(PROD_VARS.DISCORD_GUILD_ID);
  fakeDb.prepare("INSERT INTO state(key, value) VALUES ('admin_members', ?)").run(JSON.stringify([{ user: { id: OFFICER, username: "Officer" }, roles: [] }, { user: { id: MEMBER, username: "Rowan" }, roles: [] }]));
  fakeDb.prepare("INSERT INTO state(key, value) VALUES (?, ?)").run(`member_roles:${OFFICER}`, JSON.stringify([JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS).officer]));
  const transport: typeof fetch = async (input, init) => fake.fetch(input instanceof Request ? input : new Request(input, init), { FAKE_DB: new SqliteD1(fakeDb), DISCORD_APPLICATION_ID: PROD_VARS.DISCORD_APPLICATION_ID });
  const addMember = database.prepare("INSERT INTO members(id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)");
  addMember.run(OFFICER, "Officer", "officer", NOW);

  if (roster === "trial") addMember.run(MEMBER, "Rowan", "trial", NOW);
  const sent: string[] = [];

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...PROD_VARS, DISCORD_RANK_ROLE_IDS: rankMap, DB: d1, PUBLIC_SITE_ORIGIN: "https://admin.test", ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "test", DISCORD_CLIENT_SECRET: "test", DISCORD_BOT_TOKEN: "test",
    FORM_SECRET: "synthetic-admin-form-secret-at-least-32-characters", DISCORD_MENTION_HOOK_SECRET: SECRET,
    FILES: { async get() { return null; } }, JOBS: { async send(job) { sent.push(job.id); } }, JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("The apply path makes no model call."); } },
  };

  const response = decodeResponseOperationsOption(operation.response);
  const items = Option.isSome(response) && response.value.operations !== undefined ? response.value.operations : [operation.response];
  const parsed = decodeOperationListOption(items);

  async function approve(id: string, author: string, now: string): Promise<boolean> {
    if (Option.isNone(parsed)) return false;

    try {
      await runEffect(env, approveDiscordAdminPlan({ message_id: id, requester_id: author, channel_id: CHANNEL, created_at: now }, await runEffect(env, resolveDiscordAdmin(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), parsed.value))));

      return true;
    } catch (error) {
      if (!(error instanceof AdminPlanError)) throw error;
      database.prepare("UPDATE bot_requests SET state = 'refused', reason = ? WHERE message_id = ?").run(`discord_admin_reason:${error.message}`, id);

      return false;
    }
  }

  async function loadJob(id: string) {
    const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));
    assert.ok(job);

    return job;
  }

  const runAdmin = (job: Awaited<ReturnType<typeof loadJob>>, send: typeof fetch, now: string) =>
    runEffect(env, processDiscordAdminJob(job, env, withDiscordGlobalLimit(send, createDiscordGlobalLimit()), () => new Date(now)));

  let offset = 0;

  async function flush(now = NOW) {
    while (offset < sent.length) {
      const key = sent[offset++];
      assert.ok(key);
      const job = await loadJob(key);

      if (!await runAdmin(job, transport, now)) await runEffect(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(now)));
    }
  }

  const replyOf = (id: string) => String(database.prepare("SELECT reply_id FROM bot_requests WHERE message_id = ?").get(id)?.["reply_id"] ?? "0");

  async function mention(id = REQUEST, text = "In Discord, allow channel access", options: { author?: string; reply?: string; now?: string } = {}) {
    const now = options.now ?? NOW;
    const author = options.author ?? OFFICER;
    const target = options.reply ?? null;

    database.prepare(`INSERT OR IGNORE INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, undo_reply_id)
      VALUES (?, ?, 'Officer', ?, ?, ?, ?, 'filed', 'discord_admin', ?, ?)`).run(id, author, CHANNEL, text, now, now.slice(0, 10), `discord-admin:${id}`, target);

    if (target !== null) {
      const outcome = await runEffect(env, prepareDiscordUndo(env, { message_id: id, requester_id: author, channel_id: CHANNEL, created_at: now, undo_reply_id: target }));

      if (outcome !== "pending") {
        database.prepare("UPDATE bot_requests SET state = 'refused', reason = ? WHERE message_id = ?").run(`discord_admin_reason:${outcome.reason}`, id);

        return;
      }
    } else if (!await approve(id, author, now)) return;
    await runEffect(env, queueApply(env, id, now));
  }

  const state = (key: string, value: Schema.Json) => fakeDb.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
  const close = () => { database.close(); fakeDb.close(); };

  return { database, fakeDb, env, transport, mention, replyOf, loadJob, runAdmin, flush, close, state };
}

export function keepBatch(db: D1Database): Pick<D1Database, never> | { readonly batch: NonNullable<D1Database["batch"]> } {
  return db.batch === undefined ? {} : { batch: db.batch.bind(db) };
}

export function seedCharacters(f: ReturnType<typeof fixture>, className = "druid", spec = "restoration", role = "healer") {
  f.database.prepare("INSERT INTO characters(member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Rowan', 'Main', ?, ?, ?, 1), (?, 'Rowan', 'Alt', 'priest', 'holy', 'healer', 0)")
    .run(MEMBER, className, spec, role, MEMBER);
}

const decodeMemberRoles = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(Schema.String) }));

export async function heldRoles(f: ReturnType<typeof fixture>) {
  const response = await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/members/${MEMBER}`);
  const member = decodeMemberRoles(await response.json());

  return member.roles;
}
