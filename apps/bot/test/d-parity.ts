import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { registerHooks } from "node:module";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, type DiscordFetch } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { applicationDigest } from "../src/application-security.ts";
import * as Option from "effect/Option";
import { decodeEventInput, roleOptions } from "../src/events-domain.ts";
import type { Env } from "../src/index.ts";
import { runReminders } from "../src/reminders.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { run, withTestStores } from "./run-effect.ts";

const CLOUDFLARE_STUB = "data:text/javascript,export class DurableObject{constructor(c,e){this.ctx=c;this.env=e;}}export class WorkflowEntrypoint{constructor(c,e){this.ctx=c;this.env=e;}}export const env={};";

const PARITY_NOW = "2026-12-19T18:00:00.000Z";

const PARITY_OLD = "2026-12-19T12:00:00.000Z";

const PARITY_LATER = "2026-12-20T18:00:00.000Z";

const PARITY_EXPIRED_AT = "2027-01-15T18:00:00.000Z";

const SECRET = "synthetic-round-d-parity-secret-32c";

const GUILD = "200000000000000001";

const CH = "300000000000000001";

const OFFICERS_CH = "300000000000000002";

const APP = "100000000000000099";

const M_OFFICER = "100000000000000001";

const M_MEMBER = "100000000000000002";

const OFFICER_KEY = "a".repeat(64);

const MEMBER_KEY = "b".repeat(64);

const SNOWFLAKE_SEGMENT = /^\d{17,20}$/u;

const NOW_SECONDS = Math.floor(Date.parse(PARITY_NOW) / 1000);

interface ParityMeasurement {
  readonly discord: readonly string[];
  readonly outcome: string;
}

export interface RoundDParityReport {
  readonly p1_queue_first_try: ParityMeasurement;
  readonly p2_queue_retry_first: ParityMeasurement;
  readonly p2_queue_retry_second: ParityMeasurement;
  readonly p3_queue_attempt_limit: ParityMeasurement;
  readonly p3_scheduled_expiry: ParityMeasurement;
  readonly p4_event_create_draft: ParityMeasurement;
  readonly p4_event_publish: ParityMeasurement;
  readonly p4_event_card_post: ParityMeasurement;
  readonly p4_event_signup: ParityMeasurement;
  readonly p4_event_withdraw: ParityMeasurement;
  readonly p4_event_alarm_pass: ParityMeasurement;
  readonly p4_raid_withdraw_obligation: ParityMeasurement;
  readonly p4_raid_alarm_pass: ParityMeasurement;
  readonly p5_card_no_answer: ParityMeasurement;
  readonly p5_card_confirm_in_channel: ParityMeasurement;
  readonly p5_card_repost: ParityMeasurement;
  readonly p6_work_order_create: ParityMeasurement;
  readonly p6_work_order_claim: ParityMeasurement;
  readonly p6_work_order_ready: ParityMeasurement;
  readonly p6_work_order_complete: ParityMeasurement;
  readonly p6_work_order_cancel: ParityMeasurement;
  readonly p6_work_order_expire: ParityMeasurement;
  readonly p7_reminder_lost_reply: ParityMeasurement;
  readonly p7_reminder_recovery: ParityMeasurement;
}

type PostMode = "ok" | "fail_503_no_write" | "lost_reply_503";

type ListMode = "ok" | "forbid_403" | "fail_503";

interface StoredMessage {
  readonly id: string;
  readonly channel_id: string;
  readonly author: { readonly id: string };
  readonly content: string;
  readonly embeds?: readonly unknown[] | undefined;
  readonly components?: readonly unknown[] | undefined;
}

interface ParsedMessageBody {
  readonly content?: string | undefined;
  readonly embeds?: readonly unknown[] | undefined;
  readonly components?: readonly unknown[] | undefined;
}

const decodeOrderIdReply = Schema.decodeUnknownSync(
  Schema.Struct({ order: Schema.Struct({ id: Schema.String, state: Schema.String }) }),
);

const decodeMessageBodyOption = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.optionalKey(Schema.String),
    embeds: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    components: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
);

function normalizeDiscordPath(rawUrl: string): string {
  const url = new URL(rawUrl);
  const withoutApi = url.pathname.replace(/^\/api\/v\d+/u, "");

  const segments = withoutApi.split("/").map((segment, index, all) => {
    if (segment === CH) return ":channel";

    if (segment === OFFICERS_CH) return ":officers";

    if (all[index - 1] === "messages" && SNOWFLAKE_SEGMENT.test(segment)) return ":message";

    return segment;
  });

  return segments.join("/") + url.search;
}

function createParityDiscord() {
  const channels = new Map<string, StoredMessage[]>();
  const calls: string[] = [];
  let nextMessageId = 710000000000000001n;
  let nextThreadId = 720000000000000001n;
  let postQueue: PostMode[] = [];
  let listQueue: ListMode[] = [];

  const nextPostMode = (): PostMode => postQueue.shift() ?? "ok";

  const nextListMode = (): ListMode => listQueue.shift() ?? "ok";

  const readChannelMessages = (channelId: string): StoredMessage[] => {
    const existing = channels.get(channelId);

    if (existing !== undefined) return existing;

    const created: StoredMessage[] = [];
    channels.set(channelId, created);

    return created;
  };

  const parseBody = (raw: BodyInit | null | undefined): ParsedMessageBody => {
    if (raw === null || raw === undefined) return {};

    const text = String(raw);

    if (text.length === 0) return {};

    try {
      const decoded = decodeMessageBodyOption(JSON.parse(text));

      return Option.isSome(decoded) ? decoded.value : {};
    } catch {
      return {};
    }
  };

  const transport: typeof fetch = async (input, init) => {
    const rawUrl = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    calls.push(`${method} ${normalizeDiscordPath(rawUrl)}`);
    const url = new URL(rawUrl);
    const pathname = url.pathname.replace(/^\/api\/v\d+/u, "");

    if (pathname === "/users/@me") {
      return Response.json({ id: APP });
    }

    if (pathname === `/guilds/${GUILD}`) {
      return Response.json({ id: GUILD, owner_id: M_OFFICER });
    }

    if (pathname === `/guilds/${GUILD}/roles`) {
      return Response.json([]);
    }

    if (pathname === `/guilds/${GUILD}/emojis`) {
      return Response.json([]);
    }

    if (pathname === `/guilds/${GUILD}/channels`) {
      return Response.json([
        { id: CH, name: "raids", type: 0, permission_overwrites: [] },
        { id: OFFICERS_CH, name: "officers", type: 0, permission_overwrites: [] },
      ]);
    }

    const memberMatch = /^\/guilds\/[^/]+\/members\/(?<memberId>\d+)$/u.exec(pathname);

    if (memberMatch?.groups?.memberId !== undefined) {
      return Response.json({ user: { id: memberMatch.groups.memberId, username: "synth" }, roles: [] });
    }

    const threadCreateMatch = /^\/channels\/(?<channelId>\d+)\/messages\/(?<messageId>\d+)\/threads$/u.exec(pathname);

    if (threadCreateMatch !== null && method === "POST") {
      const id = String(nextThreadId);
      nextThreadId += 1n;

      return Response.json({ id, type: 11 });
    }

    const threadMembersMatch = /^\/channels\/(?<channelId>\d+)\/thread-members$/u.exec(pathname);

    if (threadMembersMatch !== null && method === "GET") {
      return Response.json([]);
    }

    const singleMessageMatch = /^\/channels\/(?<channelId>\d+)\/messages\/(?<messageId>\d+)$/u.exec(pathname);

    if (singleMessageMatch?.groups?.channelId !== undefined && singleMessageMatch.groups.messageId !== undefined) {
      const channelId = singleMessageMatch.groups.channelId;
      const messageId = singleMessageMatch.groups.messageId;

      if (method === "PATCH") {
        const body = parseBody(init?.body);
        const list = readChannelMessages(channelId);
        const index = list.findIndex(item => item.id === messageId);

        if (index !== -1) {
          const prior = list[index];

          if (prior !== undefined) {
            list[index] = {
              ...prior,
              content: body.content ?? prior.content,
              embeds: body.embeds ?? prior.embeds,
              components: body.components ?? prior.components,
            };
          }
        }

        return Response.json({ id: messageId, channel_id: channelId });
      }

      if (method === "DELETE") {
        return new Response(null, { status: 204 });
      }
    }

    const messagesMatch = /^\/channels\/(?<channelId>\d+)\/messages$/u.exec(pathname);

    if (messagesMatch?.groups?.channelId !== undefined) {
      const channelId = messagesMatch.groups.channelId;

      if (method === "GET") {
        const mode = nextListMode();

        if (mode === "forbid_403") {
          return Response.json({ message: "Missing Access", code: 50001 }, { status: 403 });
        }

        if (mode === "fail_503") {
          return Response.json({ message: "Service Unavailable" }, { status: 503 });
        }

        const afterParam = url.searchParams.get("after");
        const limitParam = Number(url.searchParams.get("limit") ?? "50");
        const limit = Number.isInteger(limitParam) && limitParam > 0 ? limitParam : 50;
        const stored = readChannelMessages(channelId);

        const filtered = afterParam !== null && SNOWFLAKE_SEGMENT.test(afterParam)
          ? stored.filter(item => BigInt(item.id) > BigInt(afterParam))
          : stored;

        const newestFirst = [...filtered].reverse().slice(0, limit);

        return Response.json(newestFirst);
      }

      if (method === "POST") {
        const mode = nextPostMode();

        if (mode === "fail_503_no_write") {
          return Response.json({ message: "Service Unavailable" }, { status: 503 });
        }

        const id = String(nextMessageId);
        nextMessageId += 1n;
        const body = parseBody(init?.body);

        const stored: StoredMessage = {
          id,
          channel_id: channelId,
          author: { id: APP },
          content: body.content ?? "",
          embeds: body.embeds,
          components: body.components,
        };

        readChannelMessages(channelId).push(stored);

        if (mode === "lost_reply_503") {
          return Response.json({ message: "Gateway Timeout" }, { status: 503 });
        }

        return Response.json({ id, channel_id: channelId });
      }
    }

    const channelMatch = /^\/channels\/(?<channelId>\d+)$/u.exec(pathname);

    if (channelMatch?.groups?.channelId !== undefined) {
      const channelId = channelMatch.groups.channelId;

      return Response.json({
        id: channelId,
        guild_id: GUILD,
        name: channelId === OFFICERS_CH ? "officers" : "raids",
        type: 0,
        permission_overwrites: [],
      });
    }

    return Response.json({});
  };

  return {
    transport,
    scoped: (): DiscordFetch => withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    drainCalls: (): readonly string[] => calls.splice(0, calls.length),
    queuePostModes: (...modes: readonly PostMode[]) => { postQueue = [...modes]; },
    queueListModes: (...modes: readonly ListMode[]) => { listQueue = [...modes]; },
  };
}

async function openParityEnv() {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alpha', 'officer', '[\"loot\",\"raid_lead\"]', ?), (?, 'Beta', 'raider', '[]', ?)")
    .run(M_OFFICER, PARITY_OLD, M_MEMBER, PARITY_OLD);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Al', 'Pha', 'Warrior', 'Fury', 'melee', 1), (2, ?, 'Be', 'Ta', 'Priest', 'Holy', 'healer', 1)")
    .run(M_OFFICER, M_MEMBER);
  database.prepare("INSERT INTO addon_character_crafts (character_id, profession, skill, max_skill, recipes_scanned_at, updated_at) VALUES (1, 'tailoring', 300, 300, ?, ?)")
    .run(NOW_SECONDS, PARITY_NOW);
  database.prepare("INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id) VALUES (1, 'tailoring', 'r1', 'Runecloth Bag', 'Runecloth Bag', 14046, 18406)")
    .run();
  database.prepare("INSERT INTO addon_update_keys (key_hash, member_id, install_name, created_at) VALUES (?, ?, 'OfficerPC', ?), (?, ?, 'MemberPC', ?)")
    .run(await applicationDigest(OFFICER_KEY), M_OFFICER, PARITY_OLD, await applicationDigest(MEMBER_KEY), M_MEMBER, PARITY_OLD);

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_APPLICATION_ID: APP,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_MENTION_HOOK_SECRET: SECRET,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CH,
    DISCORD_RAID_CHANNEL_ID: CH,
    DISCORD_REVIEW_CHANNEL_ID: CH,
    DISCORD_APPLICATIONS_CHANNEL_ID: CH,
    DISCORD_APPLY_CHANNEL_ID: CH,
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: OFFICERS_CH,
    AGENT_RUN_TOKEN_SECRET: SECRET,
    AGENT_EVAL_SECRET: SECRET,
    RELEASE_ID: "d".repeat(40),
    FILES: { async get() { return null; } },
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Parity test must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };

  return {
    database,
    env,
    close: () => { database.close(); },
  };
}

async function measureStep(
  discord: ReturnType<typeof createParityDiscord>,
  action: () => Promise<string>,
): Promise<ParityMeasurement> {
  discord.drainCalls();
  const outcome = await action();

  return { discord: discord.drainCalls(), outcome };
}

export async function measureRoundDParity(): Promise<RoundDParityReport> {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers") {
        return { url: CLOUDFLARE_STUB, shortCircuit: true };
      }

      return next(specifier, context);
    },
  });

  const realFetch = globalThis.fetch;

  try {
    const [{ consumeJobs, handleRequest, settleExpiredJobs }, { EventObject }] = await Promise.all([
      import("../src/index.ts"),
      import("../src/events-object.ts"),
    ]);

    function eventObject(env: Env, waitUntil: (work: Promise<void>) => void): InstanceType<typeof EventObject> {
      let alarm: number | null = null;
      const storage = { sql: sqliteEventSql(), setAlarm: async (at: number) => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; } };

      return Reflect.construct(EventObject, [{ storage, waitUntil }, env]);
    }

    const runWithFetch = async <A>(transport: typeof fetch, action: () => Promise<A>): Promise<A> => {
      globalThis.fetch = transport;

      try {
        return await action();
      } finally {
        globalThis.fetch = realFetch;
      }
    };

    const p1 = await (async () => {
      const fixture = await openParityEnv();
      const discord = createParityDiscord();

      try {
        const jobId = "raid-command:parity:p1";
        fixture.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'enqueued', 0, ?, ?)")
          .run(jobId, jobId, JSON.stringify({ channel_id: CH, message: { content: "Parity P1 message" } }), PARITY_OLD, PARITY_OLD);

        return await measureStep(discord, async () => {
          let status = "none";

          await consumeJobs({
            queue: "jobs",
            messages: [{ body: { id: jobId }, ack() { status = "acked"; }, retry() { status = "retried"; } }],
          }, fixture.env, discord.transport);

          const row = fixture.database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(jobId);

          return `${status}:${String(row?.["state"])}:${String(row?.["attempts"])}`;
        });
      } finally {
        fixture.close();
      }
    })();

    const [p2First, p2Second] = await (async () => {
      const fixture = await openParityEnv();
      const discord = createParityDiscord();

      try {
        const jobId = "raid-command:parity:p2";
        fixture.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'enqueued', 0, ?, ?)")
          .run(jobId, jobId, JSON.stringify({ channel_id: CH, message: { content: "Parity P2 message" } }), PARITY_OLD, PARITY_OLD);

        discord.queueListModes("fail_503", "ok");

        const first = await measureStep(discord, async () => {
          let status = "none";

          await consumeJobs({
            queue: "jobs",
            messages: [{ body: { id: jobId }, ack() { status = "acked"; }, retry() { status = "retried"; } }],
          }, fixture.env, discord.transport);

          const row = fixture.database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(jobId);

          return `${status}:${String(row?.["state"])}:${String(row?.["attempts"])}`;
        });

        const second = await measureStep(discord, async () => {
          let status = "none";

          await consumeJobs({
            queue: "jobs",
            messages: [{ body: { id: jobId }, ack() { status = "acked"; }, retry() { status = "retried"; } }],
          }, fixture.env, discord.transport);

          const row = fixture.database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(jobId);

          return `${status}:${String(row?.["state"])}:${String(row?.["attempts"])}`;
        });

        return [first, second] as const;
      } finally {
        fixture.close();
      }
    })();

    const [p3Queue, p3Expiry] = await (async () => {
      const fixture = await openParityEnv();
      const discord = createParityDiscord();

      try {
        const queueJobId = "raid-command:parity:p3-queue";
        const expiredJobId = "raid-command:parity:p3-expired";

        fixture.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, 'enqueued', ?, ?, ?), (?, ?, 'raid_command_post', ?, 'enqueued', ?, ?, ?)")
          .run(
            queueJobId, queueJobId, JSON.stringify({ channel_id: CH, message: { content: "P3 queue" } }), MAX_JOB_ATTEMPTS, PARITY_OLD, PARITY_OLD,
            expiredJobId, expiredJobId, JSON.stringify({ channel_id: CH, message: { content: "P3 expired" } }), MAX_JOB_ATTEMPTS, PARITY_OLD, PARITY_OLD,
          );

        const queueStep = await measureStep(discord, async () => {
          let status = "none";

          await consumeJobs({
            queue: "jobs",
            messages: [{ body: { id: queueJobId }, ack() { status = "acked"; }, retry() { status = "retried"; } }],
          }, fixture.env, discord.transport);

          const row = fixture.database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(queueJobId);

          return `${status}:${String(row?.["state"])}:${String(row?.["attempts"])}`;
        });

        const expiryStep = await measureStep(discord, async () => {
          await withTestStores(fixture.env, stores => settleExpiredJobs(fixture.env, PARITY_NOW, discord.scoped(), stores));
          const row = fixture.database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(expiredJobId);

          return `${String(row?.["state"])}:${String(row?.["attempts"])}`;
        });

        return [queueStep, expiryStep] as const;
      } finally {
        fixture.close();
      }
    })();

    const p4 = await (async () => {
      const fixture = await openParityEnv();
      const discord = createParityDiscord();
      const nowMs = Date.now();
      const generalStart = new Date(nowMs + 2 * 86_400_000).toISOString();
      const generalEnd = new Date(nowMs + 2 * 86_400_000 + 7_200_000).toISOString();
      const raidStart = new Date(nowMs + 3 * 86_400_000).toISOString();
      const raidEnd = new Date(nowMs + 3 * 86_400_000 + 7_200_000).toISOString();
      const raidNow = new Date(nowMs).toISOString();
      const pending: Promise<void>[] = [];

      try {
        return await runWithFetch(discord.transport, async () => {
          const obj = eventObject(fixture.env, work => { pending.push(work); });

          const draftInput = decodeEventInput({
            title: "Parity General Event",
            description: "Synthetic",
            startsAt: generalStart,
            endsAt: generalEnd,
            timeZone: "America/Chicago",
            channelId: CH,
            status: "draft",
            options: [{ id: "yes", label: "Yes", capacity: null }],
          });

          const createDraft = await measureStep(discord, async () => {
            const res = await obj.create("abcdef0123456789", draftInput, M_OFFICER, raidNow);

            return "event" in res ? `${res.event.status}:v${res.event.version}` : res.error;
          });

          const publish = await measureStep(discord, async () => {
            const res = await obj.transition("published", raidNow);

            return "event" in res ? `${res.event.status}:v${res.event.version}` : res.error;
          });

          const cardPost = await measureStep(discord, async () => {
            await obj.alarm();
            const saved = await obj.read();

            return saved === null ? "missing" : `cardPosted=${String(saved.cardPosted)}`;
          });

          const signup = await measureStep(discord, async () => {
            const res = await obj.signup(M_MEMBER, "Beta", "yes", raidNow);

            return "event" in res ? `attendees=${res.event.attendees.length}` : res.error;
          });

          const withdraw = await measureStep(discord, async () => {
            const res = await obj.signup(M_MEMBER, "Beta", null, raidNow);

            return "event" in res ? `attendees=${res.event.attendees.length}` : res.error;
          });

          const alarmPass = await measureStep(discord, async () => {
            await obj.alarm();
            const saved = await obj.read();

            return saved === null ? "missing" : `delivery=${saved.deliveryStatus}`;
          });

          const raidObj = eventObject(fixture.env, work => { pending.push(work); });

          const raidInput = decodeEventInput({
            kind: "raid",
            optional: true,
            title: "Parity Official Raid",
            description: "Synthetic",
            startsAt: raidStart,
            endsAt: raidEnd,
            timeZone: "America/Chicago",
            channelId: CH,
            status: "published",
            capacity: 20,
            createThread: true,
            reminderMinutes: [30],
            options: roleOptions({ tank: 2, healer: 4, dps: 14 }),
          });

          await raidObj.create("fedcba9876543210", raidInput, M_OFFICER, raidNow);
          await Promise.allSettled(pending.splice(0, pending.length));
          await raidObj.alarm();
          await raidObj.signup(M_MEMBER, "Beta", "dps", raidNow);
          await Promise.allSettled(pending.splice(0, pending.length));

          const raidWithdraw = await measureStep(discord, async () => {
            const res = await raidObj.signup(M_MEMBER, "Beta", null, raidNow);

            return "event" in res ? `outcome=${String(res.withdrawalOutcome)}:attendees=${res.event.attendees.length}` : res.error;
          });

          const raidAlarmPass = await measureStep(discord, async () => {
            await raidObj.alarm();
            const saved = await raidObj.read();

            return saved === null ? "missing" : `delivery=${saved.deliveryStatus}`;
          });

          await Promise.allSettled(pending.splice(0, pending.length));

          return { createDraft, publish, cardPost, signup, withdraw, alarmPass, raidWithdraw, raidAlarmPass };
        });
      } finally {
        fixture.close();
      }
    })();

    const p5 = await (async () => {
      const fixture = await openParityEnv();
      const discord = createParityDiscord();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const startA = new Date(nowMs + 4 * 86_400_000).toISOString();
      const endA = new Date(nowMs + 4 * 86_400_000 + 7_200_000).toISOString();
      const startB = new Date(nowMs + 5 * 86_400_000).toISOString();
      const endB = new Date(nowMs + 5 * 86_400_000 + 7_200_000).toISOString();

      try {
        return await runWithFetch(discord.transport, async () => {
          const objA = eventObject(fixture.env, () => {});

          const inputA = decodeEventInput({
            title: "Parity Unconfirmed A",
            description: "Synthetic",
            startsAt: startA,
            endsAt: endA,
            timeZone: "America/Chicago",
            channelId: CH,
            status: "published",
            options: [{ id: "yes", label: "Yes", capacity: null }],
          });

          await objA.create("1111222233334444", inputA, M_OFFICER, nowIso);
          discord.queuePostModes("fail_503_no_write", "fail_503_no_write", "fail_503_no_write", "ok");

          const noAnswer = await measureStep(discord, async () => {
            await objA.alarm();
            const saved = await objA.read();

            return saved === null ? "missing" : `posted=${String(saved.cardPosted)}:unconfirmed=${String(saved.cardUnconfirmed === true)}`;
          });

          const objB = eventObject(fixture.env, () => {});

          const inputB = decodeEventInput({
            title: "Parity Unconfirmed B",
            description: "Synthetic",
            startsAt: startB,
            endsAt: endB,
            timeZone: "America/Chicago",
            channelId: CH,
            status: "published",
            options: [{ id: "yes", label: "Yes", capacity: null }],
          });

          await objB.create("5555666677778888", inputB, M_OFFICER, nowIso);
          discord.queuePostModes("lost_reply_503", "fail_503_no_write", "fail_503_no_write", "ok");
          discord.queueListModes("ok", "forbid_403");
          await objB.alarm();

          const confirmInChannel = await measureStep(discord, async () => {
            const res = await objB.confirmCard();

            return "event" in res ? `posted=${String(res.event.cardPosted)}:unconfirmed=${String(res.event.cardUnconfirmed === true)}` : res.error;
          });

          const repost = await measureStep(discord, async () => {
            const res = await objA.repostCard();

            return "event" in res ? `posted=${String(res.event.cardPosted)}:unconfirmed=${String(res.event.cardUnconfirmed === true)}` : res.error;
          });

          return { noAnswer, confirmInChannel, repost };
        });
      } finally {
        fixture.close();
      }
    })();

    const p6 = await (async () => {
      const fixture = await openParityEnv();
      const discord = createParityDiscord();

      try {
        const ctx = { waitUntil() {} };

        const postOrder = (pathname: string, token: string, payload: Readonly<Record<string, string | number>>, now = PARITY_NOW) =>
          handleRequest(
            new Request(`https://tigerteam.gg${pathname}`, {
              method: "POST",
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            }),
            fixture.env,
            ctx,
            undefined,
            discord.transport,
            () => new Date(now),
          );

        let order1Id = "";

        const create = await measureStep(discord, async () => {
          const res = await postOrder("/api/addon/orders", OFFICER_KEY, {
            request_key: "parity-wo-create-1",
            recipe: "Runecloth Bag",
            quantity: 1,
            materials: "have",
          });

          const body = decodeOrderIdReply(await res.json());
          order1Id = body.order.id;

          return `${res.status}:${body.order.state}`;
        });

        const claim = await measureStep(discord, async () => {
          const res = await postOrder("/api/addon/orders/claim", MEMBER_KEY, { order_id: order1Id, command_id: "cmd-claim-1" });
          const body = decodeOrderIdReply(await res.json());

          return `${res.status}:${body.order.state}`;
        });

        const ready = await measureStep(discord, async () => {
          const res = await postOrder("/api/addon/orders/ready", MEMBER_KEY, { order_id: order1Id, command_id: "cmd-ready-1" });
          const body = decodeOrderIdReply(await res.json());

          return `${res.status}:${body.order.state}`;
        });

        const complete = await measureStep(discord, async () => {
          const res = await postOrder("/api/addon/orders/complete", OFFICER_KEY, { order_id: order1Id, command_id: "cmd-complete-1" });
          const body = decodeOrderIdReply(await res.json());

          return `${res.status}:${body.order.state}`;
        });

        const order2Res = await postOrder("/api/addon/orders", OFFICER_KEY, {
          request_key: "parity-wo-cancel-2",
          recipe: "Runecloth Bag",
          quantity: 1,
          materials: "have",
        });

        const order2Id = decodeOrderIdReply(await order2Res.json()).order.id;

        const cancel = await measureStep(discord, async () => {
          const res = await postOrder("/api/addon/orders/cancel", OFFICER_KEY, { order_id: order2Id, command_id: "cmd-cancel-1" });
          const body = decodeOrderIdReply(await res.json());

          return `${res.status}:${body.order.state}`;
        });

        const order3Res = await postOrder("/api/addon/orders", OFFICER_KEY, {
          request_key: "parity-wo-expire-3",
          recipe: "Runecloth Bag",
          quantity: 1,
          materials: "have",
        });

        const order3Id = decodeOrderIdReply(await order3Res.json()).order.id;

        const expire = await measureStep(discord, async () => {
          const res = await handleRequest(
            new Request("https://tigerteam.gg/api/addon/orders/lists", {
              headers: { Authorization: `Bearer ${MEMBER_KEY}` },
            }),
            fixture.env,
            ctx,
            undefined,
            discord.transport,
            () => new Date(PARITY_EXPIRED_AT),
          );

          const row = fixture.database.prepare("SELECT state FROM guild_work_orders WHERE id = ?").get(order3Id);

          return `${res.status}:${String(row?.["state"])}`;
        });

        return { create, claim, ready, complete, cancel, expire };
      } finally {
        fixture.close();
      }
    })();

    const [p7LostReply, p7Recovery] = await (async () => {
      const fixture = await openParityEnv();
      const discord = createParityDiscord();

      try {
        const reminderId = "rem-p7-1";

        fixture.database.prepare(`INSERT INTO member_reminders
          (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, created_at, status, attempts)
          VALUES (?, ?, 'req-p7', 'call-p7', ?, '910000000000000001', 'Check raid buffs', ?, 'America/Chicago', ?, 'open', 0)`)
          .run(reminderId, M_MEMBER, CH, PARITY_OLD, PARITY_OLD);

        discord.queuePostModes("lost_reply_503", "ok");

        const first = await measureStep(discord, async () => {
          await run(fixture.env, runReminders(fixture.env, discord.scoped(), PARITY_NOW));
          const row = fixture.database.prepare("SELECT status, attempts, channel_ref FROM member_reminders WHERE id = ?").get(reminderId);

          return `${String(row?.["status"])}:${String(row?.["attempts"])}:${String(row?.["channel_ref"] !== null)}`;
        });

        const second = await measureStep(discord, async () => {
          await run(fixture.env, runReminders(fixture.env, discord.scoped(), PARITY_LATER));
          const row = fixture.database.prepare("SELECT status, attempts, channel_ref FROM member_reminders WHERE id = ?").get(reminderId);

          return `${String(row?.["status"])}:${String(row?.["attempts"])}:${String(row?.["channel_ref"] !== null)}`;
        });

        return [first, second] as const;
      } finally {
        fixture.close();
      }
    })();

    return {
      p1_queue_first_try: p1,
      p2_queue_retry_first: p2First,
      p2_queue_retry_second: p2Second,
      p3_queue_attempt_limit: p3Queue,
      p3_scheduled_expiry: p3Expiry,
      p4_event_create_draft: p4.createDraft,
      p4_event_publish: p4.publish,
      p4_event_card_post: p4.cardPost,
      p4_event_signup: p4.signup,
      p4_event_withdraw: p4.withdraw,
      p4_event_alarm_pass: p4.alarmPass,
      p4_raid_withdraw_obligation: p4.raidWithdraw,
      p4_raid_alarm_pass: p4.raidAlarmPass,
      p5_card_no_answer: p5.noAnswer,
      p5_card_confirm_in_channel: p5.confirmInChannel,
      p5_card_repost: p5.repost,
      p6_work_order_create: p6.create,
      p6_work_order_claim: p6.claim,
      p6_work_order_ready: p6.ready,
      p6_work_order_complete: p6.complete,
      p6_work_order_cancel: p6.cancel,
      p6_work_order_expire: p6.expire,
      p7_reminder_lost_reply: p7LostReply,
      p7_reminder_recovery: p7Recovery,
    };
  } finally {
    globalThis.fetch = realFetch;
    hooks.deregister();
  }
}
