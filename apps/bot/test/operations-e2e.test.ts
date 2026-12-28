import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { test } from "node:test";
import { stageCommandCases } from "./stage-command-cases.ts";
import type { DatabaseSync } from "node:sqlite";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import type { DiscordApplicationCommand } from "../src/capabilities/command-definition.ts";
import { signCommandId, type CommandComponentInput, type CommandContext } from "../src/command-context.ts";
import { preparePrepDraftComponent } from "../src/prep-draft-commands.ts";
import { prepareLootCommand } from "../src/loot-commands.ts";
import { runLootBoard } from "../src/loot-board.ts";
import { run } from "./run-effect.ts";
import { startSeason } from "../src/domain/quartermaster.ts";
import { runPreparationMaintenance, type PreparationEnv } from "../src/preparation-commands.ts";
import { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPrepared } from "./run-effect.ts";

const APPLICATION_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const RAID_CHANNEL_ID = "300000000000000001";

const REVIEW_CHANNEL_ID = "300000000000000002";

const OFFICERS_CHANNEL_ID = "300000000000000003";

const PREP_CHANNEL_ID = "300000000000000004";

const FORM_SECRET = "test-form-secret-at-least-32-chars!";

const NOW = "2026-09-18T18:00:00.000Z";

const GM = "400000000000000001";

const OFFICER = "400000000000000002";

const RAIDER = "400000000000000003";

const TRIAL = "400000000000000004";

const RESERVE = "400000000000000005";

const NEW_MEMBER = "400000000000000006";

const LIVE_THREAD = "500000000000000001";

const BOSS_THREAD = "500000000000000002";

const REVIEW_RAID_THREAD = "500000000000000005";

interface SignedPayload {
  readonly body: string;
  readonly publicKey: string;
  readonly headers: Headers;
}

interface DiscordCall {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

interface Fixture {
  readonly database: DatabaseSync;
  readonly db: D1Database;
  readonly env: Env;
  readonly calls: DiscordCall[];
  readonly sentJobs: string[];
  readonly transport: typeof fetch;
}

interface CommandCase {
  readonly path: string;
  readonly actor: string;
  readonly values?: Readonly<Record<string, string | number | boolean>>;
  readonly users?: Readonly<Record<string, { readonly id: string; readonly username: string }>>;
  readonly channelId?: string;
  readonly place?: "dm" | "other-server";
}

function commandPaths(commands: readonly DiscordApplicationCommand[]): string[] {
  const paths: string[] = [];

  for (const command of commands) {
    const options = command.options ?? [];
    let nested = false;
    let primitiveCommand = false;

    for (const option of options) {
      nested = true;

      if (option.type === 1) {
        paths.push(`${command.name} ${option.name}`);
      } else if (option.type === 2) {
        for (const subcommand of option.options) paths.push(`${command.name} ${option.name} ${subcommand.name}`);
      } else {
        primitiveCommand = true;
      }
    }

    if (!nested || primitiveCommand) paths.push(command.name);
  }

  return paths;
}

function primitiveType(name: string, path: string): number {
  const [command, ...parts] = path.split(" ");
  let options: DiscordApplicationCommand["options"] = COMMAND_DEFINITIONS.find(entry => entry.name === command)?.options;

  for (const part of parts) {
    const nested = options?.find(option => option.name === part);
    options = nested?.type === 1 || nested?.type === 2 ? nested.options : undefined;
  }

  return options?.find(option => option.name === name)?.type ?? 3;
}

function interactionId(testId: number): string {
  return `6000000000000000${String(testId).padStart(2, "0")}`;
}

function commandBody(testId: number, item: CommandCase): string {
  const [name, group, subcommand] = item.path.split(" ");
  const values = item.values ?? {};

  const leafOptions = Object.entries(values).map(([optionName, value]) => ({
    type: primitiveType(optionName, item.path),
    name: optionName,
    value,
  }));

  let options: unknown[] = leafOptions;

  if (subcommand !== undefined && group !== undefined) {
    options = [{ type: 2, name: group, options: [{ type: 1, name: subcommand, options: leafOptions }] }];
  } else if (group !== undefined) {
    options = [{ type: 1, name: group, options: leafOptions }];
  }

  const users = item.users ?? {};

  return JSON.stringify({
    id: interactionId(testId),
    type: 2,
    application_id: APPLICATION_ID,
    guild_id: Match.value(item.place).pipe(
      Match.when("dm", () => undefined),
      Match.when("other-server", () => "999999999999999999"),
      Match.orElse(() => GUILD_ID),
    ),
    channel_id: item.channelId ?? RAID_CHANNEL_ID,
    token: `command-token-${testId}`,
    member: item.place === "dm" ? undefined : { user: { id: item.actor } },
    user: item.place === "dm" ? { id: item.actor } : undefined,
    data: {
      name,
      options: options.length === 0 ? undefined : options,
      resolved: Object.keys(users).length === 0 ? undefined : { users },
    },
  });
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function signPayload(body: string): Promise<SignedPayload> {
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(`${timestamp}${body}`));
  const publicKey = hex(await crypto.subtle.exportKey("raw", keyPair.publicKey));

  return {
    body,
    publicKey,
    headers: new Headers({
      "X-Signature-Ed25519": hex(signature),
      "X-Signature-Timestamp": timestamp,
    }),
  };
}

function signedRequest(payload: SignedPayload): Request {
  return new Request("https://bot.example/interactions", {
    method: "POST",
    headers: payload.headers,
    body: payload.body,
  });
}

const interactionResponse = looseStruct({
  type: Schema.Finite,
  data: Schema.optional(looseStruct({ content: Schema.optional(Schema.String), flags: Schema.optional(Schema.Finite) })),
});

const decodeInteractionResponse = Schema.decodeUnknownSync(interactionResponse);

const decodeLaunchReply = Schema.decodeUnknownSync(Schema.Struct({ type: Schema.Literal(4), data: Schema.Struct({ flags: Schema.Literal(64), components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ type: Schema.Literal(2), style: Schema.Literal(5), url: Schema.Literal("https://tiger.example/events") })) })) }) }));

const decodeDataContent = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }));

const decodeModalCustomId = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ custom_id: Schema.String }) }));

type InteractionResponse = typeof interactionResponse.Type;

async function responseBody(response: Response): Promise<InteractionResponse> {
  return decodeInteractionResponse(await response.json());
}

function seedMember(database: DatabaseSync, id: string, rank: string, duties: readonly string[] = []): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    `Member ${id.slice(-1)}`,
    rank,
    JSON.stringify(duties),
    "2026-09-01T00:00:00.000Z",
  );
}

function seedCharacter(database: DatabaseSync, id: number, memberId: string, firstName: string, lastName: string, className: string, spec: string, role: string): void {
  database.prepare(`
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL)
  `).run(id, memberId, firstName, lastName, className, spec, role);
}

function seedFixture(): Fixture {
  const { database, d1 } = openMigratedDatabase();
  seedMember(database, GM, "gm");
  seedMember(database, OFFICER, "officer", ["raid_lead", "loot", "recruitment"]);
  seedMember(database, RAIDER, "raider");
  seedMember(database, TRIAL, "trial");
  seedMember(database, RESERVE, "reserve");
  seedMember(database, NEW_MEMBER, "member");
  seedCharacter(database, 1, OFFICER, "Officer", "Main", "Warrior", "Protection", "tank");
  seedCharacter(database, 2, RAIDER, "Raider", "Main", "Warrior", "Protection", "tank");
  seedCharacter(database, 3, TRIAL, "Trial", "Main", "Mage", "Frost", "ranged");
  seedCharacter(database, 4, RESERVE, "Reserve", "Main", "Rogue", "Combat", "melee");
  seedCharacter(database, 5, NEW_MEMBER, "New", "Main", "Hunter", "Marksmanship", "ranged");

  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title, discord_thread)
    VALUES (1, '2026-09-20T01:00:00Z', '2026-09-20T03:00:00Z', 'Future Instance', 20, 0, 'planned', 'Future Raid', NULL)
  `).run();
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title, discord_thread)
    VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Live Instance', 20, 0, 'live', 'Live Raid', ?)
  `).run(LIVE_THREAD);
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title, discord_thread)
    VALUES (3, '2026-09-18T10:00:00Z', '2026-09-18T11:00:00Z', 'Finished Instance', 20, 0, 'done', 'Finished Raid', ?)
  `).run(REVIEW_RAID_THREAD);
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls) VALUES (3, 'Boss One', 1, 'progress', 3)").run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls) VALUES (1, 'Boss One', 1, 'progress', 1)").run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls) VALUES (2, 'Boss One', 1, 'progress', 2)").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 2, 'in', ?), (1, ?, 3, 'in', ?), (1, ?, 4, 'reserve', ?), (2, ?, 2, 'in', ?), (2, ?, 3, 'in', ?)").run(
    RAIDER, NOW, TRIAL, NOW, RESERVE, NOW, RAIDER, NOW, TRIAL, NOW,
  );
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id, set_by, set_at) VALUES (2, 'Boss One', ?, 'Interrupt lead', ?, ?, ?)").run(RAIDER, BOSS_THREAD, OFFICER, NOW);
  database.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (2, 'Boss One', ?, ?, ?, ?)").run(BOSS_THREAD, "500000000000000003", NOW, NOW);
  database.prepare("INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at) VALUES (2, ?, ?, ?, '[\"https://docs.example/raid\"]', ?, ?)").run(PREP_CHANNEL_ID, "500000000000000004", "https://docs.example/raid", NOW, NOW);
  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key, version) VALUES ('public-guide', 'Public Guide', 'https://docs.example/public', 'public', 'public-guide', 1), ('member-guide', 'Member Guide', 'https://docs.example/member', 'members', 'member-guide', 1), ('officer-guide', 'Officer Guide', 'https://docs.example/officer', 'officers', 'officer-guide', 1)").run();
  database.prepare("INSERT INTO bis_lists (id, class, spec, phase, version, status, kb_doc_id, approved_by, created_at) VALUES (1, 'Warrior', 'Protection', 'phase-1', 1, 'approved', 'public-guide', ?, ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO bis_items (list_id, slot, rank, item_id, item_name, item_url, source) VALUES (1, 'shield', 1, 101, 'Bulwark Shield', 'https://items.example/101', 'Public Guide')").run();
  const calls: DiscordCall[] = [];
  const sentJobs: string[] = [];
  const dmChannels = new Set<string>();
  const threadChannels = new Set<string>([LIVE_THREAD, BOSS_THREAD, REVIEW_RAID_THREAD]);
  let messageCounter = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const sent = init?.body;
    let body: unknown = undefined;

    if (sent !== undefined && sent !== null) {
      const text = String(sent);

      try { body = JSON.parse(text); } catch { body = text; }
    }

    calls.push({ url, method, body });

    if (method === "PATCH" && url.includes("/webhooks/")) return Response.json({});

    if (method === "GET" && url.endsWith("/users/@me")) return Response.json({ id: APPLICATION_ID });

    if (method === "GET" && url.endsWith(`/guilds/${GUILD_ID}`)) return Response.json({ id: GUILD_ID, owner_id: GM });

    if (method === "GET" && url.endsWith(`/guilds/${GUILD_ID}/roles`)) {
      return Response.json([{ id: GUILD_ID, name: "@everyone", managed: false, position: 0, permissions: String((1n << 10n) | (1n << 16n)) }]);
    }

    if (method === "GET" && url.includes(`/guilds/${GUILD_ID}/members/`)) {
      return Response.json({ user: { id: url.split("/").at(-1) }, roles: [] });
    }

    const channelMatch = method === "GET" ? /\/channels\/(\d+)$/u.exec(url) : null;

    if (channelMatch !== null) {
      const channelId = channelMatch[1] ?? "";

      if (dmChannels.has(channelId)) return Response.json({ id: channelId, type: 1 });

      if (threadChannels.has(channelId)) {
        return Response.json({ id: channelId, name: "thread", type: 11, guild_id: GUILD_ID, parent_id: RAID_CHANNEL_ID });
      }

      return Response.json({ id: channelId, name: "channel", type: 0, guild_id: GUILD_ID, permission_overwrites: [] });
    }

    if (method === "GET") return Response.json([]);
    messageCounter += 1;
    const id = String(700000000000000000n + BigInt(messageCounter));

    if (url.endsWith("/users/@me/channels")) {
      dmChannels.add(id);

      return Response.json({ id });
    }

    if (url.endsWith("/threads")) {
      threadChannels.add(id);

      return Response.json({ id });
    }

    const messageChannelMatch = /\/channels\/(\d+)\/messages$/u.exec(url);

    return Response.json({ id, channel_id: messageChannelMatch?.[1] ?? RAID_CHANNEL_ID });
  };

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_APPLICATION_ID: APPLICATION_ID,
    DISCORD_CLIENT_SECRET: "test-client-secret",
    DISCORD_BOT_TOKEN: "test-bot-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: "400000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "400000000000000002",
    DISCORD_TRIAL_ROLE_ID: "400000000000000003",
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL_ID,
    DISCORD_REVIEW_CHANNEL_ID: REVIEW_CHANNEL_ID,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL_ID,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000011",
    DISCORD_PREP_CHANNEL_ID: PREP_CHANNEL_ID,
    FILES: { async get() { return null; } },
    FORM_SECRET,
    JOBS: { async send(input): Promise<void> { sentJobs.push(input.id); } },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() {
      return { response: "" };
    } },
    AI_GATEWAY_NAME: "test-gateway",
    AI_REVIEW_MODEL: "test-review-model",
    AI_PREP_MODEL: "test-prep-model",
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: "300000000000000006",
    PREP_DRAFT: { async createBatch(options) { return options.map(option => ({ id: option.id })); } },
    PUBLIC_SITE_ORIGIN: "https://tiger.example",
  };

  return { database, db: d1, env, calls, sentJobs, transport };
}

type QueueBatchConsumer = typeof consumeJobs;

async function drainQueue(
  fixture: Fixture,
  env: Env,
  from: number,
  options: { readonly expectRetries?: boolean; readonly consume?: QueueBatchConsumer } = {},
): Promise<void> {
  const queued = fixture.sentJobs.slice(from);
  const acked = new Set<number>();
  const duplicateAcks: string[] = [];
  const retried: string[] = [];

  const messages = queued.map((id, index) => ({
    body: { id },
    ack(): void {
      if (acked.has(index)) duplicateAcks.push(id);
      else acked.add(index);
    },
    retry(): void { retried.push(id); },
  }));

  const consumer = options.consume ?? consumeJobs;

  if (messages.length > 0) await consumer({ messages }, env, fixture.transport);

  assert.deepEqual(duplicateAcks, [], `queued jobs must not be acked more than once: ${duplicateAcks.join(", ")}`);

  if (options.expectRetries !== true) {
    const retryDetails = retried.map(id => {
      const row = fixture.database.prepare("SELECT kind, state, error FROM jobs WHERE id = ?").get(id);

      return `${id} (${String(row?.["kind"])}, ${String(row?.["state"])}): ${String(row?.["error"])}`;
    });

    assert.deepEqual(retried, [], `queued jobs must not silently retry: ${retryDetails.join("; ")}`);

    const unacked = queued.filter((_id, index) => !acked.has(index));

    assert.deepEqual(unacked, [], `every queued job must be acked: missing ${unacked.join(", ")}`);
    assert.equal(acked.size, messages.length, "every queued job must be acked once");
  }
}

interface CommandResult {
  readonly initial: InteractionResponse;
  readonly patches: readonly unknown[];
  readonly calls: readonly DiscordCall[];
}

async function invoke(fixture: Fixture, item: CommandCase, testId: number): Promise<CommandResult> {
  const signed = await signPayload(commandBody(testId, item));
  const tasks: Promise<void>[] = [];
  const context = { waitUntil(task: Promise<void>): void { tasks.push(task); } };
  const transport = fixture.transport;
  const env = { ...fixture.env, DISCORD_PUBLIC_KEY: signed.publicKey, DISCORD_LOOT_STANDINGS_CHANNEL_ID: "300000000000000007" };
  const callStart = fixture.calls.length;
  const queueStart = fixture.sentJobs.length;
  const commandNow = new Date(NOW);
  const response = await handleRequest(signedRequest(signed), env, context, undefined, transport, () => commandNow);
  const initial = await responseBody(response);

  for (let index = 0; index < tasks.length; index += 1) await tasks[index];
  await drainQueue(fixture, env, queueStart);

  const calls = fixture.calls.slice(callStart);

  const patches = calls
    .filter(call => call.method === "PATCH" && call.url.includes("/webhooks/") && call.body !== undefined)
    .map(call => call.body);

  return { initial, patches, calls };
}

function assertCommandResponse(result: CommandResult, path: string): void {
  const type = result.initial.type;
  assert.ok(type === 4 || type === 5 || type === 9, `${path} returned an invalid interaction response`);
  const text = [result.initial, ...result.patches].map(value => JSON.stringify(value)).join("\n");
  assert.equal(text.includes("That didn't go through."), false, `${path} failed before it returned a domain reply`);
  assert.equal(text.includes("That command doesn't work."), false, `${path} did not reach a command handler`);
  assert.equal(text.includes("That gear command doesn't work."), false, `${path} did not reach the gear domain adapter`);
}

test("only the GM gets survey controls and opening them sends no invitations", async t => {
  const fixture = seedFixture();

  t.after(() => fixture.database.close());

  for (const actor of [OFFICER, GM]) {
    const result = await invoke(fixture, { path: "officer members survey", actor }, actor === GM ? 710 : 711);
    const content = JSON.stringify([result.initial, ...result.patches]);

    assert.equal(result.initial.data?.flags, 64);
    assert.equal(content.includes("tiger-team:command:survey:"), actor === GM);
    assert.equal(fixture.sentJobs.length, 0);
  }
});

const COMMAND_CASES: readonly CommandCase[] = [
  { path: "events browse", actor: RAIDER },
  { path: "events create", actor: RAIDER },
  { path: "craft order", actor: RAIDER, values: { recipe: "Missing test recipe", materials: "have" } },
  { path: "officer events launcher", actor: OFFICER },
  { path: "officer events create", actor: OFFICER, values: { title: "Guild event", start: "2026-12-20T20:00", end: "2026-12-20T22:00", channel: RAID_CHANNEL_ID } },
  { path: "raid signup", actor: RAIDER },
  { path: "raid withdraw", actor: RAIDER, values: { raid: "1" } },
  { path: "away", actor: RAIDER },
  { path: "ah", actor: RAIDER, values: { item: "Flask of the Titans" } },
  { path: "raid schedule", actor: RAIDER },
  { path: "raid roster", actor: RAIDER, values: { raid: "1" } },
  { path: "raid plan", actor: RAIDER, values: { raid: "2" } },
  { path: "raid ready", actor: RAIDER, values: { boss: "Boss One" }, channelId: BOSS_THREAD },
  { path: "raid log", actor: RAIDER, values: { raid: "1" } },
  { path: "me character set", actor: RAIDER, values: { name: "Gamma Alt", class: "warrior", spec: "protection" } },
  { path: "me character remove", actor: RAIDER, values: { character: "Gamma Alt" } },
  { path: "me character main", actor: RAIDER, values: { character: "Raider Main" } },
  { path: "me profile", actor: RAIDER },
  { path: "me settings", actor: RAIDER, values: { timezone: GUILD_TIME_ZONE, surveys: "on" } },
  { path: "loot bis", actor: OFFICER, values: { spec: "Protection" } },
  { path: "officer raid create", actor: OFFICER },
  { path: "officer raid roster", actor: OFFICER, values: { raid: "1" } },
  { path: "officer raid check", actor: OFFICER, values: { raid: "2" } },
  { path: "officer raid cancel", actor: OFFICER, values: { raid: "1", reason: "maintenance" } },
  { path: "officer raid plan", actor: OFFICER, values: { raid: "3" } },
  { path: "officer raid attendance", actor: OFFICER, values: { raid: "2", member: RAIDER, status: "present" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } } },
  { path: "officer raid log", actor: OFFICER, values: { report: "https://forever.warcraftlogs.com/reports/AbCdEf1234567890", raid: "1" } },
  { path: "officer raid assign", actor: OFFICER, values: { boss: "Boss One", member: RAIDER, duty: "Interrupt lead" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } }, channelId: LIVE_THREAD },
  { path: "officer loot record", actor: OFFICER, values: { item: "Bulwark Shield", member: RAIDER, boss: "Boss One", reason: "upgrade", raid: "3" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } }, channelId: LIVE_THREAD },
  { path: "officer members trial", actor: OFFICER, values: { member: TRIAL }, users: { [TRIAL]: { id: TRIAL, username: "Trial" } } },
  { path: "officer members crew", actor: OFFICER, values: { member: RAIDER, crew: "amber" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } } },
  { path: "loot me", actor: RAIDER },
  { path: "loot item", actor: RAIDER, values: { item: "Bulwark Shield" } },
  { path: "loot why", actor: RAIDER, values: { item: "Bulwark Shield" } },
  { path: "loot standings", actor: RAIDER, values: { ledger: "prized" } },
  { path: "loot history", actor: RAIDER, values: { member: RAIDER }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } } },
  { path: "me legendary", actor: RAIDER, values: { action: "status" } },
  { path: "loot legendary", actor: RAIDER },
  { path: "officer loot legendary", actor: OFFICER, values: { action: "check" } },
  { path: "loot prized", actor: RAIDER },
  { path: "officer loot prized", actor: OFFICER, values: { item: "Tempest of Chaos" } },
  { path: "officer loot season", actor: GM },
  { path: "officer members rank", actor: GM, values: { member: NEW_MEMBER, rank: "officer", duties: "recruitment", name: "Recruiter Main", class: "priest", role: "healer" }, users: { [NEW_MEMBER]: { id: NEW_MEMBER, username: "New Member" } } },
  { path: "officer raid seats", actor: GM, values: { role: "melee", classes: "Rogue, Warrior" } },
  { path: "officer server access", actor: GM, values: { channel: RAID_CHANNEL_ID, role: "400000000000000003", level: "see" } },
  { path: "officer server role-create", actor: GM, values: { name: "Friends and Family" } },
  { path: "officer members funnel", actor: OFFICER },
  { path: "officer members survey", actor: GM },
  { path: "officer members bounty-board", actor: OFFICER },
  { path: "me professions", actor: RAIDER },
  { path: "officer professions report", actor: OFFICER },
  { path: "officer professions preview", actor: OFFICER },
  { path: "officer professions post", actor: OFFICER, values: { channel: OFFICERS_CHANNEL_ID } },
  { path: "officer addon link", actor: OFFICER },
  { path: "officer addon unlink", actor: OFFICER },
  { path: "officer agent-usage", actor: GM },
  { path: "officer addon held", actor: OFFICER },
  { path: "officer raid bench", actor: OFFICER, values: { raid: "2", member: RAIDER, to: 90 }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } } },
  { path: "officer loot incident", actor: OFFICER, values: { item: "Bulwark Shield", what: "Traded to the wrong player.", kind: "wrong_delivery", to: RAIDER, raid: "2" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } } },
  { path: "officer loot resolve", actor: OFFICER, values: { id: 1, resolution: "Traded back to the winner." } },
  { path: "officer loot incidents", actor: OFFICER, values: { show: "all" } },
  { path: "loot incidents", actor: RAIDER },
  { path: "loot guide", actor: RAIDER, values: { section: "raiders" } },
];

test("every registered command path has a valid signed request and reaches a domain response", async () => {
  const registered = commandPaths(COMMAND_DEFINITIONS).sort();
  const cases = COMMAND_CASES.map(item => item.path).sort();
  assert.deepEqual(cases, registered);
  const stagedCases = stageCommandCases({ gm: GM, officer: OFFICER, raider: RAIDER, trial: TRIAL, newMember: NEW_MEMBER, trialRole: "test-trial-role", eventDate: "2026-12-20", awayText: "away" });
  assert.deepEqual(stagedCases.map(item => item.path).sort(), registered, "The deployed stage covers every registered command path.");
  const fixture = seedFixture();

  for (let index = 0; index < COMMAND_CASES.length; index += 1) {
    const item = COMMAND_CASES[index];
    assert.ok(item);
    const result = await invoke(fixture, item, index + 1);
    assertCommandResponse(result, item.path);

    if (item.path === "me legendary") {
      assert.deepEqual(result.patches, [{
        content: "Your season position will show after the next freeze.\nYour current main or role is ineligible. You can join the list here.",
        allowed_mentions: { parse: [] },
      }]);
    }

    if (item.path === "loot legendary") assert.match(JSON.stringify(result.patches), /Taldramir, the Whispering Wood/u);

    if (item.path === "officer loot legendary") assert.match(JSON.stringify(result.patches), /verified receipts/u);

    if (item.path === "craft order") {
      assert.match(JSON.stringify([result.initial, ...result.patches]), /No shared guild scan lists that recipe\./u);
      assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM guild_work_orders").get()?.["count"], 0);
    }

    if (!item.path.startsWith("officer ") && !item.path.startsWith("events ") && item.path !== "raid signup") {
      assert.ok(result.initial.type === 9 || result.initial.data?.flags === 64, `${item.path} answers privately in a server channel`);
    }

    if (["events create", "events browse", "raid signup", "officer raid create"].includes(item.path)) {
      const launch = decodeLaunchReply(result.initial);

      assert.equal(launch.data.components[0]?.components.length, 1);
      assert.equal(result.patches.length, 0, "The website path is the first private reply.");
    }

    if (item.path === "raid roster") assert.equal(result.calls.filter(call => call.url.includes("/channels/") && call.url.includes("/messages")).length, 0, "roster show is a private look: it posts no raw signups in #raid or anywhere");

    if (item.path === "officer raid roster") assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM raid_roster_proposals WHERE raid_id = 1 AND status = 'draft'").get()?.["count"], 1);

    if (item.path === "officer raid check") {
      assert.equal(result.initial.data?.flags, 64);
      assert.match(JSON.stringify(result.patches), /Seats signed up or late:/u);
    }

    if (item.path === "raid schedule") {
      const reply = JSON.stringify(result.patches);
      assert.match(reply, /<t:\d+:F>/u);
      assert.doesNotMatch(reply, /2026-09-24T01:00:00\.000Z/u);
    }

    if (item.path === "raid schedule") assert.match(JSON.stringify(result.patches), /Future Raid .*Away for this raid/u);

    if (item.path === "officer raid bench") assert.match(JSON.stringify([result.initial, result.patches]), /Bench saved\..*from minute 0 to minute 90/u);

    if (item.path === "officer loot incidents" || item.path === "loot incidents") assert.match(JSON.stringify([result.initial, result.patches]), /#1 Wrong delivery · Bulwark Shield \(to Raider Main\) · Traded to the wrong player\. · resolved: Traded back to the winner\./u, `${item.path} shows the incident`);

    if (item.path === "away") assert.equal(result.initial.type, 9);

    if (item.path === "me professions") assert.equal(result.initial.type, 9);

    if (item.path === "officer professions report") assert.match(JSON.stringify(result.patches), /Profession plans/u);

    if (item.path === "officer professions post") {
      assert.match(JSON.stringify(result.patches), /Preview for <#300000000000000003>/u);
      assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id LIKE 'professions-announce:%'").get()?.["count"], 0, "a preview posts nothing");
    }

    if (item.path === "officer raid cancel") assert.equal(fixture.database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "cancelled");

    if (item.path === "officer raid attendance") assert.equal(fixture.database.prepare("SELECT status FROM attendance WHERE raid_id = 2 AND member_id = ?").get(RAIDER)?.["status"], "present");

    if (item.path === "officer raid assign") assert.equal(fixture.database.prepare("SELECT role_text FROM assignments WHERE raid_id = 2 AND boss = 'Boss One' AND member_id = ?").get(RAIDER)?.["role_text"], "Interrupt lead");

    if (item.path === "raid ready") assert.ok(fixture.database.prepare("SELECT read_at FROM assignments WHERE raid_id = 2 AND boss = 'Boss One' AND member_id = ?").get(RAIDER)?.["read_at"]);

    if (item.path === "loot bis") assert.ok(result.patches.concat([result.initial]).some(value => JSON.stringify(value).includes("Bulwark Shield")));

    if (item.path === "officer addon link") {
      assert.match(JSON.stringify(result.patches), /link code is `[A-Z0-9]{4}-[A-Z0-9]{4}`/u);
      assert.equal(result.calls.some(call => call.url.includes("/channels/") && JSON.stringify(call.body ?? "").includes("link code")), false, "the code is never posted in a channel");
      assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM addon_link_codes").get()?.["count"], 1);
    }

    if (item.path === "officer loot record") assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM loot WHERE interaction_id = ?").get(interactionId(index + 1))?.["count"], 1);

    if (item.path === "officer members crew") assert.equal(fixture.database.prepare("SELECT crew FROM members WHERE id = ?").get(RAIDER)?.["crew"], "amber");

    if (item.path === "officer members trial") assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM trial_reviews WHERE member_id = ? AND status = 'open'").get(TRIAL)?.["count"], 1);

    if (item.path === "officer members rank") assert.equal(fixture.database.prepare("SELECT rank FROM members WHERE id = ?").get(NEW_MEMBER)?.["rank"], "officer");

    if (item.path === "officer members funnel") {
      assert.match(JSON.stringify(result.patches), /Posting the funnel report/u);
      assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id LIKE 'funnel-report:manual:%'").get()?.["count"], 1);
    }

    if (item.path === "officer raid seats") {
      assert.match(JSON.stringify(result.patches), /Melee: we take Rogue, Warrior\. Saved\./u);
      assert.equal(fixture.database.prepare("SELECT value FROM settings WHERE key = 'seat_classes'").get()?.["value"], '{"melee":["rogue","warrior"]}');
    }
  }

  fixture.database.close();
});

test("withdraw with no options uses the next raid, and signup opens the events app", async () => {
  const fixture = seedFixture();
  const next = fixture.database.prepare("SELECT id, starts_at, ends_at FROM raids WHERE starts_at > ? AND status <> 'cancelled' ORDER BY starts_at LIMIT 1").get(NOW);
  const later = (value: string): string => new Date(Date.parse(value) + 14 * 86_400_000).toISOString();

  fixture.database.prepare("UPDATE raids SET starts_at = ?, ends_at = ? WHERE id = ?").run(later(String(next?.["starts_at"])), later(String(next?.["ends_at"])), Number(next?.["id"]));
  const withdrawn = await invoke(fixture, { path: "raid withdraw", actor: RAIDER }, 80);

  assert.match(JSON.stringify(withdrawn.patches), /Marked away for 1 raid/u);

  const signed = await invoke(fixture, { path: "raid signup", actor: RAIDER }, 81);

  assert.match(JSON.stringify(signed.initial), /https:\/\/tiger\.example\/events/u, "raid signup opens the events app");
  assert.equal(signed.patches.length, 0);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM signups WHERE raid_id = ? AND member_id = ? AND state = 'in'").get(Number(next?.["id"]), RAIDER)?.["count"], 0, "the old raid record gets no signup");
  fixture.database.close();
});

test("member commands run in a server channel and in a DM with the bot, both private; another server is refused", async () => {
  const fixture = seedFixture();
  const dm = await invoke(fixture, { path: "me profile", actor: RAIDER, place: "dm" }, 84);

  assert.match(JSON.stringify(dm.patches), /\*\*Rank:\*\* Raider/u);
  assert.equal(dm.initial.data?.flags, 64);

  const channel = await invoke(fixture, { path: "me profile", actor: RAIDER }, 86);

  assert.match(JSON.stringify(channel.patches), /\*\*Rank:\*\* Raider/u);
  assert.equal(channel.initial.data?.flags, 64, "the deferred reply in a server channel is ephemeral");

  const schedule = await invoke(fixture, { path: "raid schedule", actor: RAIDER, place: "dm" }, 87);

  assert.match(JSON.stringify(schedule.patches), /Next raids/u);

  const signed = await signPayload(commandBody(85, { path: "me profile", actor: RAIDER, place: "other-server" }));
  const refused = await handleRequest(signedRequest(signed), { ...fixture.env, DISCORD_PUBLIC_KEY: signed.publicKey }, { waitUntil(): void {} }, undefined, fixture.transport, () => new Date(NOW));

  assert.equal(refused.status, 403);
  fixture.database.close();
});

test("a new name from /me character set is an extra character; the reply explains nickname sync", async () => {
  const fixture = seedFixture();
  const added = await invoke(fixture, { path: "me character set", actor: RAIDER, values: { name: "Delta Alt", class: "warrior", spec: "protection" } }, 100);
  assert.match(JSON.stringify(added.patches), /Character added\. Your main is unchanged\. The bot uses your confirmed in-game main for your Discord server nickname\./u);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM characters WHERE member_id = ? AND is_main = 1").get(RAIDER)?.["count"], 1);
  fixture.database.close();
});

test("invalid, duplicate, and malicious command options do not change domain state", async () => {
  const fixture = seedFixture();
  const beforeCharacters = fixture.database.prepare("SELECT COUNT(*) AS count FROM characters").get()?.["count"];
  const invalid = await invoke(fixture, { path: "me character set", actor: RAIDER, values: { name: "Bad Input", class: "not-a-class", spec: "nope" } }, 101);
  assertCommandResponse(invalid, "character add invalid");
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM characters").get()?.["count"], beforeCharacters);

  const unknown = await invoke(fixture, { path: "raid signup", actor: RAIDER, values: { raid: "1", character: "Raider Main", injected: "DROP TABLE members" } }, 102);
  assertCommandResponse(unknown, "signup unknown option");
  assert.deepEqual(unknown.initial, {
    type: 4,
    data: { content: "That doesn't match the command menu. Open the menu and try again.", flags: 64, allowed_mentions: { parse: [] } },
  });
  assert.deepEqual(unknown.patches, []);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM signups WHERE raid_id = 1 AND member_id = ? AND state = 'in'").get(RAIDER)?.["count"], 1);

  const duplicate = await invoke(fixture, { path: "officer loot record", actor: OFFICER, values: { item: "Bulwark Shield", member: RAIDER, boss: "Boss One", reason: "first", raid: "3" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } }, channelId: LIVE_THREAD }, 103);
  assertCommandResponse(duplicate, "loot record first");
  const duplicateAgain = await invoke(fixture, { path: "officer loot record", actor: OFFICER, values: { item: "Bulwark Shield", member: RAIDER, boss: "Boss One", reason: "second", raid: "3" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } }, channelId: LIVE_THREAD }, 103);
  assertCommandResponse(duplicateAgain, "loot record replay");
  const duplicateRefused = await invoke(fixture, { path: "officer loot record", actor: OFFICER, values: { item: "Bulwark Shield", member: RAIDER, boss: "Boss One", reason: "accidental second", raid: "3" }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } }, channelId: LIVE_THREAD }, 1030);
  assertCommandResponse(duplicateRefused, "loot record duplicate refused");
  assert.match(JSON.stringify(duplicateRefused.patches), /second_copy/u);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM loot WHERE interaction_id = ?").get(interactionId(1030))?.["count"], 0);
  const secondCopy = await invoke(fixture, { path: "officer loot record", actor: OFFICER, values: { item: "Bulwark Shield", member: RAIDER, boss: "Boss One", reason: "confirmed second", raid: "3", second_copy: true }, users: { [RAIDER]: { id: RAIDER, username: "Raider" } }, channelId: LIVE_THREAD }, 1031);
  assertCommandResponse(secondCopy, "loot record second copy");
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM loot WHERE interaction_id = ?").get(interactionId(1031))?.["count"], 1);
  const lootCount = fixture.database.prepare("SELECT COUNT(*) AS count FROM loot WHERE interaction_id = ?").get(interactionId(103))?.["count"];
  assert.equal(lootCount, 1, `${JSON.stringify(duplicate)} ${JSON.stringify(duplicateAgain)} rows=${JSON.stringify(fixture.database.prepare("SELECT interaction_id, raid_id, item_name, review_post_ref FROM loot").all())}`);

  fixture.database.prepare("INSERT INTO member_memory (member_id, text, source_request_id, source_channel_id, created_at, last_used_at) VALUES (?, 'synthetic note', 'r1', NULL, ?, ?)").run(RAIDER, NOW, NOW);
  const beforeMember = { ...fixture.database.prepare("SELECT timezone, memory_off FROM members WHERE id = ?").get(RAIDER) };

  for (const [offset, values] of ([{ timezone: "UTC", memory: "off" }, { memory: "show" }, { forget: "all" }] as const).entries()) {
    const retired = await invoke(fixture, { path: "me settings", actor: RAIDER, values }, 104 + offset);
    assert.equal(retired.initial.type, 4);
    assert.equal(retired.patches.length, 0);
    assert.match(retired.initial.data?.content ?? "", /command menu/u);
  }

  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM member_memory WHERE member_id = ?").get(RAIDER)?.["count"], 1);
  assert.deepEqual({ ...fixture.database.prepare("SELECT timezone, memory_off FROM members WHERE id = ?").get(RAIDER) }, beforeMember);
  fixture.database.close();
});

test("public feeds show the award reason and omit the awarding officer ID", async () => {
  const fixture = seedFixture();
  fixture.database.prepare("UPDATE raids SET status = 'done' WHERE id = 2").run();
  fixture.database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status, pulls, killed_at) VALUES (2, 'Boss Two', 2, 'killed', 3, ?)").run("2026-09-18T18:30:00Z");
  fixture.database.prepare("INSERT INTO loot (id, raid_id, character_id, item_id, item_name, boss, awarded_by, reason, awarded_at, interaction_id) VALUES (1, 2, 2, 101, 'Bulwark Shield', 'Boss One', ?, 'Public award reason', ?, 'public-test')").run(OFFICER, NOW);
  const context = { waitUntil(): void {} };
  const roster = await handleRequest(new Request("https://tiger.example/public/roster.json"), fixture.env, context, undefined, fetch, () => new Date(NOW));
  const progress = await handleRequest(new Request("https://tiger.example/public/progress.json"), fixture.env, context, undefined, fetch, () => new Date(NOW));
  const loot = await handleRequest(new Request("https://tiger.example/public/loot.json"), fixture.env, context, undefined, fetch, () => new Date(NOW));
  const payload = `${JSON.stringify(await roster.json())}\n${JSON.stringify(await progress.json())}\n${JSON.stringify(await loot.json())}`;
  assert.equal(payload.includes(OFFICER), false);
  assert.equal(payload.includes("Public award reason"), true);
  assert.match(payload, /Boss Two/u);
  fixture.database.close();
});

test("Quartermaster in Discord keeps the season and answers standing and award questions, and has no claim card", async () => {
  const fixture = seedFixture();
  const ctx = { env: fixture.env, context: { waitUntil(): void {} }, transport: withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), now: NOW } satisfies CommandContext;

  const reply = async (response: Response | null): Promise<string> => {
    assert.ok(response);

    return decodeDataContent(await response.json()).data.content;
  };

  const input = (actor: string, path: readonly [string, ...string[]], values: Record<string, string> = {}) =>
    ({ id: "700000000000000001", actorId: actor, token: "t", channelId: LIVE_THREAD, name: path[0], path, values: new Map(Object.entries(values)), users: {} });

  const command = async (actor: string, path: readonly [string, ...string[]], values: Record<string, string> = {}): Promise<string> =>
    reply(await runPrepared(ctx.env, prepareLootCommand(input(actor, path, values), ctx)));

  assert.match(await command(OFFICER, ["qm", "season"]), /Only the Guild Master/u);
  assert.match(await command(GM, ["qm", "season"]), /Season 1 is open\.\n5 members in each ledger/u);
  assert.equal(await runPrepared(ctx.env, prepareLootCommand(input(OFFICER, ["qm", "drop"], { item: "Bulwark Shield", boss: "Boss One", raid: "2" }), ctx)), null, "Discord opens no drop");
  assert.equal(fixture.calls.some(call => call.method === "POST" && call.url.endsWith(`/channels/${LIVE_THREAD}/messages`)), false, "no claim card is posted");
  assert.equal(Number(fixture.database.prepare("SELECT COUNT(*) AS count FROM qm_drops").get()?.["count"]), 0);

  const entries = [{ memberId: RAIDER, name: "Raider Main", claim: "main", qualified: false, inGroup: true, reason: "Wins: equal credit, earlier turn.", before: { num: "0", den: "1", turn: 1 }, after: { num: "-1", den: "2", turn: 6 } }];
  const decided = JSON.stringify({ group: "main", ledger: "ordinary", contested: false, winnerId: RAIDER, entries });

  fixture.database.prepare("INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, closed_at, result, winner_id) VALUES (1, 2, 'Boss One', 'Bulwark Shield', 0, 'delivered', ?, ?, ?, ?, ?)").run(GM, NOW, NOW, decided, RAIDER);
  assert.match(await command(RAIDER, ["qm", "me"]), /Ordinary main-spec ledger: credit 0 · turn \d+ of 5/u);
  assert.match(await command(RAIDER, ["qm", "me"]), /Recruit: 0 of 6 credited raids/u);
  assert.match(await command(RAIDER, ["qm", "why"], { item: "Bulwark Shield" }), /Main spec\*\* group · Ordinary main-spec ledger/u);
  fixture.database.close();
});

test("a prep draft decision edits the draft message and removes its buttons", async () => {
  const fixture = seedFixture();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, message_id, created_at, updated_at) VALUES ('d1', 1, ?, 'ready', 'Draft body', '600000000000000001', ?, ?), ('d2', 1, ?, 'ready', 'Draft body', '600000000000000002', ?, ?)").run(GM, NOW, NOW, GM, NOW, NOW);
  const ctx = { env: fixture.env, context: { waitUntil(): void {} }, transport: withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), now: NOW } satisfies CommandContext;

  const decide = async (type: 3 | 5, action: string, id: string, values: ReadonlyMap<string, string> = new Map()): Promise<string> => {
    const input = { id: "i", type, actorId: GM, token: "t", channelId: null, customId: await signCommandId("prep", action, id, FORM_SECRET), values, selectedValues: [], messageId: "m" } satisfies CommandComponentInput;
    const response = await runPrepared(ctx.env, preparePrepDraftComponent(input, ctx));

    assert.ok(response);

    return decodeDataContent(await response.json()).data.content;
  };

  const edits = (messageId: string): readonly unknown[] => fixture.calls.filter(call => call.method === "PATCH" && call.url.endsWith(`/channels/300000000000000006/messages/${messageId}`)).map(call => call.body);

  fixture.database.prepare("UPDATE prep_ai_drafts SET boss_plans = ? WHERE id = 'd1'").run(JSON.stringify({ bosses: [{ boss: "Boss One", assignments: [], notes: "", sources: [] }], removed: [] }));
  assert.equal(await decide(5, "txt", "d1_1-1", new Map([["body", "Edited body"]])), "Prep draft saved. The Raid Lead or GM can approve it now.");
  assert.match(JSON.stringify(edits("600000000000000001")), /"embeds":\[\{"description":".*Edited body"\}\]/u);
  assert.doesNotMatch(JSON.stringify(edits("600000000000000001")), /tiger-team:prep-draft/u);

  assert.equal(await decide(3, "discard", "d2"), "Prep draft discarded.");
  const closed = JSON.stringify(edits("600000000000000002"));
  assert.match(closed, /"components":\[\]/u);
  assert.ok(closed.includes(`Future Raid · <t:1789866000:F>\\nDiscarded by <@${GM}>.`), closed);
  fixture.database.close();
});

test("maintenance closes a prep draft left pending by a failed Workflow instance", async () => {
  const fixture = seedFixture();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('old', 1, ?, 'pending', '2026-09-18T17:00:00.000Z', '2026-09-18T17:00:00.000Z'), ('new', 1, ?, 'pending', '2026-09-18T17:50:00.000Z', '2026-09-18T17:50:00.000Z')").run(GM, GM);

  await run(fixture.env, runPreparationMaintenance(fixture.env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const status = (id: string): string => String(fixture.database.prepare("SELECT status FROM prep_ai_drafts WHERE id = ?").get(id)?.["status"]);

  assert.equal(status("old"), "failed", "pending for an hour");
  assert.equal(status("new"), "pending", "pending for ten minutes");
  fixture.database.close();
});

test("maintenance restarts a stalled prep draft Workflow under a new id", async () => {
  const fixture = seedFixture();
  const batches: { readonly id: string }[] = [];
  const recorded = fixture.env.PREP_DRAFT;
  assert.ok(recorded);

  const env = {
    ...fixture.env,
    PREP_DRAFT: {
      async createBatch(options) {
        const started = await recorded.createBatch(options);

        return (batches.push(...started), started);
      },
      async get() {
        return { status: async () => ({ status: "errored" as const }), terminate: async () => {} };
      },
    },
  } satisfies PreparationEnv;

  const tenMinutesAgo = new Date(Date.parse(NOW) - 10 * 60_000).toISOString();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('d1', 1, ?, 'pending', ?, ?)").run(GM, tenMinutesAgo, tenMinutesAgo);

  await run(env, runPreparationMaintenance(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const secondId = `prep-d1-${Date.parse(NOW)}`;
  assert.deepEqual(batches.map(batch => batch.id), [secondId]);
  const draft = fixture.database.prepare("SELECT status, updated_at, workflow_id, restarts FROM prep_ai_drafts WHERE id = 'd1'").get();
  assert.equal(String(draft?.["status"]), "pending");
  assert.equal(String(draft?.["updated_at"]), NOW);
  assert.equal(String(draft?.["workflow_id"]), secondId);
  assert.equal(Number(draft?.["restarts"]), 1);
  fixture.database.close();
});

function prepWorkflow(batches: { readonly id: string }[], runningId?: string): NonNullable<PreparationEnv["PREP_DRAFT"]> {
  return {
    async createBatch(options) {
      const jobs = options.map(option => ({ id: option.id }));
      batches.push(...jobs);

      return jobs;
    },
    async get(id) {
      const status: "running" | "errored" = id === runningId ? "running" : "errored";

      return { status: async () => ({ status }), terminate: async () => {} };
    },
  };
}

test("maintenance restarts no prep draft while a recent tick holds the claim", async () => {
  const fixture = seedFixture();
  const batches: { readonly id: string }[] = [];

  const env = {
    ...fixture.env,
    PREP_DRAFT: prepWorkflow(batches),
  } satisfies PreparationEnv;

  const twentyMinutesAgo = new Date(Date.parse(NOW) - 20 * 60_000).toISOString();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('d1', 1, ?, 'pending', ?, ?)").run(GM, twentyMinutesAgo, twentyMinutesAgo);

  await run(env, runPreparationMaintenance(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(batches.length, 1);

  await run(env, runPreparationMaintenance(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(batches.map(batch => batch.id), [`prep-d1-${Date.parse(NOW)}`]);
  fixture.database.close();
});

test("maintenance restarts a prep draft at most twice", async () => {
  const fixture = seedFixture();
  const batches: { readonly id: string }[] = [];

  const env = {
    ...fixture.env,
    E2E_FAST_WORKFLOW: "true",
    PUBLIC_SITE_ORIGIN: "https://tiger.example.test",
    PREP_DRAFT: prepWorkflow(batches),
  } satisfies PreparationEnv;

  const twoMinutesAgo = new Date(Date.parse(NOW) - 2 * 60_000).toISOString();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('d1', 1, ?, 'pending', ?, ?)").run(GM, twoMinutesAgo, twoMinutesAgo);

  await run(env, runPreparationMaintenance(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await run(env, runPreparationMaintenance(env, new Date(Date.parse(NOW) + 60_000).toISOString(), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await run(env, runPreparationMaintenance(env, new Date(Date.parse(NOW) + 120_000).toISOString(), withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.deepEqual(batches.map(batch => batch.id), [
    `prep-d1-${Date.parse(NOW)}`,
    `prep-d1-${Date.parse(NOW) + 60_000}`,
  ]);
  assert.equal(Number(fixture.database.prepare("SELECT restarts FROM prep_ai_drafts WHERE id = 'd1'").get()?.["restarts"]), 2);
  fixture.database.close();
});

test("maintenance restarts no prep draft while its instance is live", async () => {
  const fixture = seedFixture();
  const batches: { readonly id: string }[] = [];

  const env = {
    ...fixture.env,
    PREP_DRAFT: prepWorkflow(batches, "prep-d1"),
  } satisfies PreparationEnv;

  const tenMinutesAgo = new Date(Date.parse(NOW) - 10 * 60_000).toISOString();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('d1', 1, ?, 'pending', ?, ?)").run(GM, tenMinutesAgo, tenMinutesAgo);

  await run(env, runPreparationMaintenance(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.deepEqual(batches, []);
  assert.equal(String(fixture.database.prepare("SELECT updated_at FROM prep_ai_drafts WHERE id = 'd1'").get()?.["updated_at"]), tenMinutesAgo);
  fixture.database.close();
});

test("maintenance restarts no prep draft within 5 minutes of the stale close", async () => {
  const fixture = seedFixture();
  const batches: { readonly id: string }[] = [];

  const env = {
    ...fixture.env,
    PREP_DRAFT: prepWorkflow(batches),
  } satisfies PreparationEnv;

  const twentySevenMinutesAgo = new Date(Date.parse(NOW) - 27 * 60_000).toISOString();
  const eightMinutesAgo = new Date(Date.parse(NOW) - 8 * 60_000).toISOString();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES ('d1', 1, ?, 'pending', ?, ?)").run(GM, twentySevenMinutesAgo, eightMinutesAgo);

  await run(env, runPreparationMaintenance(env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.deepEqual(batches, []);
  const draft = fixture.database.prepare("SELECT status, restarts FROM prep_ai_drafts WHERE id = 'd1'").get();
  assert.equal(String(draft?.["status"]), "pending");
  assert.equal(Number(draft?.["restarts"]), 0);
  fixture.database.close();
});

test("guide commands work for every raid rank; the Member rank keeps only its own commands", async () => {
  const fixture = seedFixture();
  const later = (value: string): string => new Date(Date.parse(value) + 14 * 86_400_000).toISOString();
  const raid = fixture.database.prepare("SELECT starts_at, ends_at FROM raids WHERE id = 1").get();

  fixture.database.prepare("UPDATE raids SET starts_at = ?, ends_at = ? WHERE id = 1").run(later(String(raid?.["starts_at"])), later(String(raid?.["ends_at"])));
  seedCharacter(fixture.database, 6, GM, "Guild", "Master", "Paladin", "Holy", "healer");
  const refusal = /Only |for active members|only for|can't use|cannot use|have access/u;
  let testId = 200;

  const run = async (path: string, actor: string, values: CommandCase["values"] = {}): Promise<string> => {
    testId += 1;
    const result = await invoke(fixture, { path, actor, place: "dm", values }, testId);

    return [result.initial, ...result.patches].map(value => JSON.stringify(value)).join("\n");
  };

  const guide: readonly (readonly [string, CommandCase["values"]?])[] = [
    ["raid schedule"], ["raid withdraw", { raid: "1" }], ["raid roster", { raid: "1" }], ["raid plan", { raid: "2" }],
    ["loot bis"], ["loot me"], ["me profile"], ["me character main", {}],
  ];

  for (const actor of [GM, OFFICER, RAIDER, TRIAL, RESERVE]) {
    for (const [path, values] of guide) assert.doesNotMatch(await run(path, actor, values), refusal, `${path} for ${actor}`);
  }

  assert.doesNotMatch(await run("raid schedule", NEW_MEMBER), /\/raid signup/u);
  assert.doesNotMatch(await run("me profile", NEW_MEMBER), refusal);
  assert.doesNotMatch(await run("loot me", NEW_MEMBER), refusal);

  for (const [path, values] of [["raid roster", { raid: "1" }], ["raid plan", { raid: "2" }], ["loot bis", undefined]] as const) {
    assert.match(await run(path, NEW_MEMBER, values), refusal, `${path} for Member`);
  }

  fixture.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 5, 'in', ?)").run(NEW_MEMBER, NOW);
  assert.match(await run("raid withdraw", NEW_MEMBER, { raid: "1" }), /Marked away for 1 raid/u);

  assert.match(await run("loot me", "400000000000000099"), /for active members/u);

  fixture.database.prepare("UPDATE members SET duties = '[\"raid_lead\"]' WHERE id = ?").run(RAIDER);
  assert.match(await run("officer raid attendance", RAIDER, { raid: "2", member: TRIAL, status: "present" }), /Only the Raid Lead or GM/u);
  assert.match(await run("officer raid check", RAIDER, { raid: "2" }), /Only an Officer or the GM/u);
  fixture.database.close();
});

test("signed public requests open the profession modal and refuse a foreign save", async () => {
  const fixture = seedFixture();
  const opened = await invoke(fixture, { path: "me professions", actor: RAIDER, place: "dm" }, 190);
  const modal = decodeModalCustomId(opened.initial);

  assert.equal(opened.initial.type, 9);

  const body = JSON.stringify({
    id: "700000000000000191", type: 5, application_id: APPLICATION_ID, token: "profession-foreign-save",
    user: { id: TRIAL }, data: { custom_id: modal.data.custom_id, components: [
      { type: 18, component: { type: 3, custom_id: "primary", values: ["alchemy"] } },
      { type: 18, component: { type: 3, custom_id: "secondary", values: [] } },
      { type: 18, component: { type: 3, custom_id: "status", values: ["tentative"] } },
      { type: 18, component: { type: 3, custom_id: "flexible", values: ["yes"] } },
    ] },
  });

  const signed = await signPayload(body);
  const tasks: Promise<void>[] = [];
  const response = await handleRequest(signedRequest(signed), { ...fixture.env, DISCORD_PUBLIC_KEY: signed.publicKey }, { waitUntil(task) { tasks.push(task); } }, undefined, fixture.transport, () => new Date(NOW));

  assert.equal((await responseBody(response)).type, 5);

  for (const task of tasks) await task;
  assert.match(JSON.stringify(fixture.calls), /Can't find that character/u);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
  const ownerPayload = await signPayload(body.replace(TRIAL, RAIDER));
  const ownerTasks: Promise<void>[] = [];
  const ownerReply = await handleRequest(signedRequest(ownerPayload), { ...fixture.env, DISCORD_PUBLIC_KEY: ownerPayload.publicKey }, { waitUntil(task) { ownerTasks.push(task); } }, undefined, fixture.transport, () => new Date(NOW));

  assert.equal((await responseBody(ownerReply)).type, 5);

  for (const task of ownerTasks) await task;
  assert.equal(fixture.database.prepare("SELECT revision FROM profession_plans WHERE character_id = 2").get()?.["revision"], 1);
  assert.match(JSON.stringify(fixture.calls), /Saved\. \*\*Raider Main/u);
  fixture.database.close();
});

test("Legendary publication and member opt-in schedule board updates outside a raid", async t => {
  const fixture = seedFixture();
  t.after(() => fixture.database.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timers = t.mock.method(globalThis, "setTimeout");
  const channel = "300000000000000007";
  const env = { ...fixture.env, DISCORD_LOOT_STANDINGS_CHANNEL_ID: channel };
  const now = "2026-09-23T18:00:00.000Z";
  fixture.database.prepare("UPDATE characters SET class = 'Priest', spec = 'Holy', role = 'healer' WHERE member_id = ? AND is_main = 1").run(RAIDER);
  const season = await run(fixture.db, startSeason({ member_id: GM }, { name: "Season 1", seed: "test", now }));
  assert.equal(season.outcome, "ok");
  await run(env.DB, runLootBoard(env, now, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit())));
  assert.ok(fixture.calls.some(call => call.method === "POST" && call.url.includes(`/channels/${channel}/messages`)));
  assert.ok(!JSON.stringify(fixture.calls).includes("Taldramir"));
  fixture.calls.length = 0;
  const details = JSON.stringify({ classes: ["PRIEST", "SHAMAN", "DRUID"], roles: ["healer"], components: [{ item_id: 266436, quantity: 25 }] });

  const actions: CommandCase[] = [
    { path: "officer loot legendary", actor: GM, values: { action: "publish", reason: "Healer mains only", details } },
    { path: "me legendary", actor: RAIDER, values: { action: "join" } },
    { path: "me legendary", actor: RAIDER, values: { action: "leave" } },
  ];

  for (const [index, item] of actions.entries()) {
    const tasks: Promise<void>[] = [];
    const context = { waitUntil(task: Promise<void>) { tasks.push(task); } };
    const signed = await signPayload(commandBody(80 + index, item));
    const before = timers.mock.calls.length;
    const response = await handleRequest(signedRequest(signed), { ...env, DISCORD_PUBLIC_KEY: signed.publicKey }, context, undefined, fixture.transport, () => new Date(now));

    assert.equal((await responseBody(response)).type, 5);
    await tasks[0];
    assert.ok(timers.mock.calls.slice(before).some(call => call.arguments[1] === 500), item.path);
    t.mock.timers.tick(500);
    await Promise.all(tasks);
  }

  const messages = fixture.calls.filter(call => call.url.includes(`/channels/${channel}/messages`));
  const posts = messages.filter(call => call.method === "POST");
  assert.equal(posts.length, 1, "publication appends one list and keeps the existing standings");
  assert.match(JSON.stringify(posts[0]?.body), /Taldramir/u);
  assert.ok(!messages.some(call => call.method === "DELETE"));
  const edits = messages.filter(call => call.method === "PATCH" && JSON.stringify(call.body).includes("Taldramir"));
  assert.equal(edits.length, 2);
  assert.equal(edits[0]?.url, edits[1]?.url);
  assert.match(JSON.stringify(edits[0]?.body), /Raider Main/u);
  assert.doesNotMatch(JSON.stringify(edits[1]?.body), /Raider Main/u);

  assert.equal(fixture.database.prepare("SELECT count(*) AS n FROM qm_chain_activation").get()?.["n"], 0);
  assert.equal(fixture.database.prepare("SELECT count(*) AS n FROM qm_chain_events WHERE kind = 'opt_in'").get()?.["n"], 1);
  assert.equal(fixture.database.prepare("SELECT count(*) AS n FROM qm_chain_versions WHERE effective_at = at").get()?.["n"], 1);
});

for (const [name, seasons, fail] of [
  ["a loot write refreshes the board outside a raid window", ["Season 2"], false],
  ["the board shows the latest season when two loot writes finish before the refresh", ["Season 2", "Season 3"], false],
  ["a failed board refresh leaves the loot command successful", ["Season 2"], true],
] as const) {
  test(name, async t => {
    const fixture = seedFixture();

    t.after(() => fixture.database.close());
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timers = t.mock.method(globalThis, "setTimeout");
    const outside = "2026-09-23T18:00:00.000Z";
    const channel = "300000000000000007";
    const env = { ...fixture.env, DISCORD_LOOT_STANDINGS_CHANNEL_ID: channel };
    const first = await run(fixture.db, startSeason({ member_id: GM }, { name: "Season 1", seed: "test", now: outside }));

    assert.equal(first.outcome, "ok");
    await run(env.DB, runLootBoard(env, outside, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit())));
    fixture.calls.length = 0;
    const tasks: Promise<void>[] = [];
    const context = { waitUntil(task: Promise<void>) { tasks.push(task); } };
    let refreshFailed = false;

    assert.ok(fixture.db.batch);

    const db: D1Database = {
      batch: fixture.db.batch.bind(fixture.db),
      prepare(sql) {
        if (fail && sql === "SELECT value FROM settings WHERE key = ?") {
          refreshFailed = true;
          throw new Error("Board state read failed");
        }

        return fixture.db.prepare(sql);
      },
    };

    for (const [index, season] of seasons.entries()) {
      const item = { path: "officer loot season", actor: GM, values: { name: season } };
      const signed = await signPayload(commandBody(90 + index, item));
      const commandTask = tasks.length;
      const response = await handleRequest(signedRequest(signed), { ...env, DB: db, DISCORD_PUBLIC_KEY: signed.publicKey }, context, undefined, fixture.transport, () => new Date(outside));

      assert.equal((await responseBody(response)).type, 5);
      await tasks[commandTask];
      assert.match(JSON.stringify(fixture.calls.filter(call => call.url.includes("/webhooks/")).at(-1)?.body), new RegExp(`${season} is open`, "u"));
    }

    assert.equal(fixture.calls.some(call => call.url.includes(`/channels/${channel}/messages`)), false);
    assert.ok(timers.mock.calls.some(call => call.arguments[1] === 500), "the refresh timer must start before the clock advances");
    t.mock.timers.tick(500);
    await Promise.all(tasks);
    const latest = seasons.at(-1);
    const edits = fixture.calls.filter(call => call.method === "PATCH" && call.url.includes(`/channels/${channel}/messages/`));

    assert.equal(fixture.database.prepare("SELECT name FROM qm_seasons WHERE status = 'open'").get()?.["name"], latest);

    if (seasons.length === 1) assert.equal(edits.length, fail ? 0 : 1);
    assert.equal(refreshFailed, fail);

    if (!fail) assert.match(JSON.stringify(edits.at(-1)?.body), new RegExp(`Loot standings · ${latest}`, "u"));
  });
}

function lootCommand(fixture: Fixture) {
  const ctx = { env: fixture.env, context: { waitUntil(): void {} }, transport: withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), now: NOW } satisfies CommandContext;

  const command = async (id: string, path: readonly string[], values: Record<string, string>, actorId: string) => {
    const response = await runPrepared(ctx.env, prepareLootCommand({ id, actorId, token: "t", channelId: LIVE_THREAD, name: "qm", path: ["qm", ...path], values: new Map(Object.entries(values)), users: {} }, ctx));
    assert.ok(response);

    return decodeDataContent(await response.json()).data.content;
  };

  return { command, ctx };
}

test("rule 36: /officer loot season opens the next season and /officer loot prized sets the season of an item", async () => {
  const fixture = seedFixture();
  const { command, ctx } = lootCommand(fixture);
  let nextId = 1;
  const run = (path: readonly string[], values: Record<string, string>, actorId = GM) => command(`7000000000000000${String(nextId++).padStart(2, "0")}`, path, values, actorId);

  fixture.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (7001, 'Crown of Ids', 4, 'ordinary')").run();
  assert.match(await run(["season"], { name: "Season 1" }), /Season 1 is open\.\n\d+ members in each ledger/u);
  assert.match(await run(["season"], { name: "Season 1" }), /open already/u, "the same name is not a second season");
  assert.match(await run(["season"], { name: "Season 2" }, RAIDER), /Only the Loot & Gear Officer or the Guild Master opens the next loot season/u);
  assert.match(await run(["season"], { name: "Season 2" }), /Not yet\./u);
  ctx.now = "2026-09-19T02:00:00.000Z";
  assert.match(await run(["season"], { name: "Season 2" }), /Season 2 is open\.\nNo new draw\. Each ledger starts in the closing order of Season 1/u);
  assert.deepEqual(fixture.database.prepare("SELECT name, status FROM qm_seasons ORDER BY id").all().map(row => [row["name"], row["status"]]), [["Season 1", "closed"], ["Season 2", "open"]]);
  assert.match(await run(["prized"], { item: "7001", list: "season" }), /Give the season name/u);
  assert.match(await run(["prized"], { item: "7001", list: "season", season: "Nope" }), /No loot season has that name/u);
  assert.match(await run(["prized"], { item: "7001", list: "season", season: "Season 2" }), /Saved\. 1 item is in Season 2 now\./u);
  assert.equal(fixture.database.prepare("SELECT season_id FROM qm_items WHERE item_id = 7001").get()?.["season_id"], 2);
  assert.match(await run(["prized"], { item: "9999", list: "season", season: "Season 2" }), /1 item was not found/u);
  fixture.database.close();
});

test("/officer loot season show reads the opening order only for a current officer or the GM", async () => {
  const fixture = seedFixture();
  const { command } = lootCommand(fixture);
  const run = (values: Record<string, string>, actorId: string) => command("700000000000000001", ["season"], values, actorId);

  assert.match(await run({ name: "Season 1" }, GM), /Season 1 is open/u);
  assert.match(await run({ show: "prized" }, RAIDER), /Only the Loot & Gear Officer or the Guild Master can read the season lists/u, "a raider reads no list");
  assert.doesNotMatch(await run({ show: "prized" }, RAIDER), /opening order/u);
  assert.match(await run({ show: "prized" }, GM), /Season 1 · Prized opening order/u);
  fixture.database.close();
});

test("must fail: /officer loot prized takes an item id for Add and Remove, like the web page", async () => {
  const fixture = seedFixture();
  const { command } = lootCommand(fixture);
  let nextId = 1;
  const prized = (values: Record<string, string>) => command(`7000000000000000${String(nextId++).padStart(2, "0")}`, ["prized"], values, GM);

  const status = (): string => String(fixture.database.prepare("SELECT status FROM qm_items WHERE item_id = 7001").get()?.["status"]);

  fixture.database.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (7001, 'Crown of Ids', 4, 'ordinary')").run();

  assert.match(await prized({ item: "7001", list: "add" }), /prized list/u);
  assert.equal(status(), "prized", "the known item changed");
  assert.match(await prized({ item: "7001", list: "remove" }), /off the prized list/u);
  assert.equal(status(), "ordinary");
  assert.match(await prized({ item: "7001", list: "remove" }), /7001 was not on the prized list\. Nothing was changed\./u, "Remove needs a prized row: a known ordinary item is not a success");
  assert.match(await prized({ item: "Crown of Ids", list: "remove" }), /Crown of Ids was not on the prized list\. Nothing was changed\./u, "the same by name");
  assert.equal(status(), "ordinary");
  assert.match(await prized({ item: "9999", list: "add" }), /No item with id 9999/u, "an id that nobody saw is not saved as a name");
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM qm_items WHERE name IN ('7001', '9999')").get()?.["count"], 0);
  assert.match(await prized({ item: "Nothing Here", list: "remove" }), /Nothing Here was not on the prized list\. Nothing was changed\./u, "removing an item that does not exist is not a success");
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS count FROM qm_items WHERE name = 'Nothing Here'").get()?.["count"], 0);
  fixture.database.close();
});

test("must fail: /officer loot prized refuses ambiguous item names with candidate IDs and replays saved receipts after a second variant appears", async () => {
  const fixture = seedFixture();
  const { command } = lootCommand(fixture);
  let nextId = 1;
  const prized = (values: Record<string, string>, id = `7100000000000000${String(nextId++).padStart(2, "0")}`) => command(id, ["prized"], values, GM);

  fixture.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'closed', 's1', ?, ?), (2, 'Season 2', 'open', 's1', ?, ?)").run(GM, NOW, GM, NOW);
  fixture.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7002, 'Shared Crown', 4, 'prized', NULL), (7001, 'Shared Crown', 4, 'ordinary', NULL)").run();
  fixture.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7010, 'Solo Helm', 4, 'ordinary', NULL)").run();

  assert.match(await prized({ item: "Shared Crown", list: "add" }), /7001, 7002/u);
  assert.match(await prized({ item: "Shared Crown", list: "remove" }), /7001, 7002/u);
  assert.match(await prized({ item: "Shared Crown", list: "season", season: "Season 2" }), /7001, 7002/u);
  assert.deepEqual(
    fixture.database.prepare("SELECT item_id, status, season_id FROM qm_items WHERE item_id IN (7001, 7002) ORDER BY item_id").all().map(row => ({ ...row })),
    [
      { item_id: 7001, status: "ordinary", season_id: null },
      { item_id: 7002, status: "prized", season_id: null },
    ],
  );

  assert.match(await prized({ item: "7001", list: "add" }), /prized list/u);
  assert.equal(fixture.database.prepare("SELECT status FROM qm_items WHERE item_id = 7001").get()?.["status"], "prized");

  const firstAdd = await prized({ item: "Solo Helm", list: "add" }, "710000000000000099");

  assert.match(firstAdd, /prized list/u);
  fixture.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7011, 'Solo Helm', 4, 'unreviewed', NULL)").run();
  assert.equal(await prized({ item: "Solo Helm", list: "add" }, "710000000000000099"), firstAdd);
  assert.equal(fixture.database.prepare("SELECT status FROM qm_items WHERE item_id = 7011").get()?.["status"], "unreviewed");
  fixture.database.close();
});

test("a signed Surveys off request sends a private warning when the save reply is lost", async t => {
  const fixture = seedFixture();

  t.after(() => fixture.database.close());
  assert.ok(fixture.db.batch);

  let saves = 0;

  const db: D1Database = {
    batch: fixture.db.batch.bind(fixture.db),
    prepare(sql) {
      const statement = fixture.db.prepare(sql);

      if (!/UPDATE members SET survey_optin/u.test(sql)) return statement;

      const bind = statement.bind.bind(statement);

      t.mock.method(statement, "bind", (...values: Parameters<typeof bind>) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);

        t.mock.method(bound, "first", async () => {
          await first();
          saves += 1;
          throw new Error("lost survey acknowledgement");
        });

        return bound;
      });

      return statement;
    },
  };

  const customId = await signCommandId("survey", "off", "abcdef-0", FORM_SECRET);

  const signed = await signPayload(JSON.stringify({
    id: "700000000000000192", type: 3, application_id: APPLICATION_ID, token: "survey-off",
    user: { id: RAIDER }, data: { component_type: 2, custom_id: customId },
  }));

  const tasks: Promise<void>[] = [];

  const response = await handleRequest(signedRequest(signed), { ...fixture.env, DB: db, DISCORD_PUBLIC_KEY: signed.publicKey },
    { waitUntil(task) { tasks.push(task); } }, undefined, fixture.transport, () => new Date(NOW));

  const initial = await responseBody(response);

  assert.equal(initial.type, 5);
  assert.equal(initial.data?.flags, 64);

  for (const task of tasks) await task;

  assert.equal(saves, 1);
  assert.equal(fixture.database.prepare("SELECT survey_optout FROM members WHERE id = ?").get(RAIDER)?.["survey_optout"], 1);

  const replies = fixture.calls.filter(call => call.method === "PATCH" && call.url.includes("/webhooks/"));

  assert.equal(replies.length, 1);
  assert.match(JSON.stringify(replies[0]?.body), /settings update could not be confirmed/u);
});

test("slash /officer members rank preserves duties when omitted, clears them with clear, and blocks officers from changing them", async () => {
  const fixture = seedFixture();

  try {
    const setOfficer = await invoke(fixture, {
      path: "officer members rank",
      actor: GM,
      values: { member: RAIDER, rank: "officer", duties: "loot, raid_lead" },
    }, 901);

    assert.match(JSON.stringify(setOfficer.patches), /with Loot & Gear Officer, Raid Lead/u);
    assert.equal(fixture.database.prepare("SELECT duties FROM members WHERE id = ?").get(RAIDER)?.["duties"], '["loot","raid_lead"]');

    const changeRankOnly = await invoke(fixture, {
      path: "officer members rank",
      actor: GM,
      values: { member: RAIDER, rank: "raider" },
    }, 902);

    assert.match(JSON.stringify(changeRankOnly.patches), /with Loot & Gear Officer, Raid Lead/u);
    assert.equal(fixture.database.prepare("SELECT rank FROM members WHERE id = ?").get(RAIDER)?.["rank"], "raider");
    assert.equal(fixture.database.prepare("SELECT duties FROM members WHERE id = ?").get(RAIDER)?.["duties"], '["loot","raid_lead"]');

    const officerRefusedClear = await invoke(fixture, {
      path: "officer members rank",
      actor: OFFICER,
      values: { member: RAIDER, rank: "trial", duties: "clear" },
    }, 903);

    assert.match(JSON.stringify(officerRefusedClear.patches), /Guild Master/u);
    assert.equal(fixture.database.prepare("SELECT duties FROM members WHERE id = ?").get(RAIDER)?.["duties"], '["loot","raid_lead"]');

    const officerKeepsDuties = await invoke(fixture, {
      path: "officer members rank",
      actor: OFFICER,
      values: { member: RAIDER, rank: "trial" },
    }, 904);

    assert.match(JSON.stringify(officerKeepsDuties.patches), /with Loot & Gear Officer, Raid Lead/u);
    assert.equal(fixture.database.prepare("SELECT duties FROM members WHERE id = ?").get(RAIDER)?.["duties"], '["loot","raid_lead"]');

    const gmClear = await invoke(fixture, {
      path: "officer members rank",
      actor: GM,
      values: { member: RAIDER, rank: "raider", duties: "clear" },
    }, 905);

    assert.match(JSON.stringify(gmClear.patches), /with no duties/u);
    assert.equal(fixture.database.prepare("SELECT duties FROM members WHERE id = ?").get(RAIDER)?.["duties"], "[]");

    const auditLines = fixture.database.prepare("SELECT line FROM bot_log_events ORDER BY rowid").all().map(row => String(row["line"]));
    assert.ok(auditLines.some(line => line.includes("Loot & Gear Officer, Raid Lead")));
    assert.ok(auditLines.some(line => line.includes("no duties")));

    const dmJobs = fixture.database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'raid-command:rank:%'").get()?.["n"];
    assert.ok(Number(dmJobs) >= 3);
  } finally {
    fixture.database.close();
  }
});

test("drainQueue fails loudly when a queued job retries instead of silently swallowing retry calls", async t => {
  const fixture = seedFixture();

  t.after(() => fixture.database.close());
  t.mock.method(console, "error", () => {});

  const jobId = "raid-command:rank:retry-check";

  fixture.database.prepare(
    "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'enqueued', 0, ?, ?)",
  ).run(jobId, jobId, JSON.stringify({ channel_id: RAID_CHANNEL_ID, message: { content: "hello" } }), NOW, NOW);

  fixture.sentJobs.push(jobId);

  const failingFixture: Fixture = {
    ...fixture,
    transport: async () => new Response("upstream error", { status: 500 }),
  };

  await assert.rejects(() => drainQueue(failingFixture, fixture.env, 0), /retried|acked|retry/u);
});

test("drainQueue rejects duplicate acknowledgements that hide an unacked job", async t => {
  const fixture = seedFixture();

  t.after(() => fixture.database.close());
  fixture.sentJobs.push("job-first", "job-second");

  const duplicateAckConsumer: QueueBatchConsumer = async batch => {
    const first = batch.messages[0];

    assert.ok(first !== undefined);
    first.ack();
    first.ack();
  };

  await assert.rejects(
    () => drainQueue(fixture, fixture.env, 0, { consume: duplicateAckConsumer }),
    /more than once|missing|acked/u,
  );
});
