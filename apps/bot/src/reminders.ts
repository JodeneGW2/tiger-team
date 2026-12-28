import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { toError } from "@tiger/core/error";
import { OPEN_LIMIT, type RemindMeSaveInput, type SaveResult } from "./capabilities/reminder-data.ts";
import type { Reminder } from "./stores/reminder-store.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { D1Failed } from "./stores/d1.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { dueRow, ReminderStore, reminderPostOnceFence } from "./stores/reminder-store.ts";
import { discordMessagesPath, isDefiniteRefusalStatus, postOnce, PostOnceError, type DiscordMessagePayload, type DiscordFetch } from "@tiger/core/discord";
import { AdminHttpError, adminDiscord } from "./discord-admin-http.ts";
import { decoded, discordFailed } from "./discord-calls.ts";
import * as Schema from "effect/Schema";
import { createHistoryReadabilityVerifier, hasPostOnceAttempt, isHistoryAccessStatus, postOnceLedger, recoveryMessageSchema } from "./discord-rest.ts";

const decodeRecoveryMessage = Schema.decodeUnknownSync(recoveryMessageSchema);

const decodeRecoveryMessages = Schema.decodeUnknownSync(Schema.Array(recoveryMessageSchema));

const BATCH = 20;

const LEASE_MS = 4 * 60_000;

const CHANNEL_TRIES = 3;

const DM_TRIES = 6;

export interface ReminderEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
}

type ReminderDeliveryStores = ReminderStore | PostOnceStore;

const failReminder = (operation: string, cause: unknown): D1Failed => new D1Failed({ operation, cause });

function sameInstant(left: string, right: string): boolean {
  const leftMs = Date.parse(left);

  return Number.isFinite(leftMs) && leftMs === Date.parse(right);
}

export interface ReminderWrite extends RemindMeSaveInput {
  readonly memberId: string;
  readonly requestId: string;
  readonly callId: string;
  readonly channelId: string;
}

export const saveReminder = (input: ReminderWrite, onDispatch?: () => void): Effect.Effect<SaveResult, D1Failed, ReminderStore> =>
  Effect.gen(function* () {
    const store = yield* ReminderStore;
    const id = crypto.randomUUID().slice(0, 8);

    yield* store.insert({
      id,
      memberId: input.memberId,
      requestId: input.requestId,
      callId: input.callId,
      channelId: input.channelId,
      body: input.body,
      dueAt: input.dueAt,
      zone: input.zone,
      now: input.now,
      zoneSource: input.zoneSource,
      openLimit: OPEN_LIMIT,
    }, onDispatch);

    const saved = yield* store.readByCall(input.requestId, input.callId, input.memberId, onDispatch);

    if (saved === null) return { kind: "full" };

    const { channelId, zoneSource, status, ...reminder } = saved;

    return yield* Match.value(status).pipe(
      Match.when("open", () => {
        const matches = reminder.body === input.body
          && channelId === input.channelId
          && reminder.timeZone === input.zone
          && (zoneSource === null || (zoneSource === "given") === (input.zoneSource === "given"))
          && sameInstant(reminder.dueAt, input.dueAt);

        return Effect.succeed(matches ? { kind: "saved" as const, reminder, zoneSource } : { kind: "conflict" as const });
      }),
      Match.whenOr("cancelled", "sent", "failed", current => Effect.succeed({ kind: "closed" as const, status: current })),
      Match.orElse(current => Effect.fail(failReminder("reminders.save", new Error(`Unexpected reminder status: ${current}`)))),
    );
  });

export const openReminders = (memberId: string, channelId: string): Effect.Effect<Reminder[], D1Failed, ReminderStore> =>
  Effect.flatMap(ReminderStore, store => store.listOpen(memberId, OPEN_LIMIT, channelId));

export interface CancelCall {
  readonly requestId: string;
  readonly callId: string;
}

function reminderJobKey(id: string, viaDm: boolean): string {
  return `${viaDm ? "reminder-dm" : "reminder"}:${id}`;
}

export const cancelReminder = (memberId: string, id: string, now: string, call?: CancelCall, onDispatch?: () => void): Effect.Effect<boolean, D1Failed, ReminderStore> =>
  Effect.gen(function* () {
    const store = yield* ReminderStore;

    const changed = yield* store.cancel({
      id,
      memberId,
      now,
      requestId: call?.requestId ?? null,
      callId: call?.callId ?? null,
      channelJobKey: reminderJobKey(id, false),
      dmJobKey: reminderJobKey(id, true),
    }, onDispatch);

    if (changed) return true;

    if (call === undefined) return false;

    return yield* store.confirmCancelledByCall(id, memberId, call.requestId, call.callId, onDispatch);
  });

const decodeDueRow = Schema.decodeUnknownSync(dueRow);

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeDmChannel = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

type Due = typeof dueRow.Type;

function reminderText(row: Pick<Due, "member_id" | "body">, viaDm: boolean, channelId: string): string {
  const head = viaDm ? `<@${row.member_id}> you asked me to remind you (I could not post in <#${channelId}>):` : `<@${row.member_id}> you asked me to remind you:`;

  return `${head}\n${row.body}`;
}

type DeliveryOutcome = "sent" | "failed" | "retry" | "cancelled" | "skipped";

class ReminderEligibilityChanged extends Error {
  constructor() {
    super("Reminder delivery state changed");
    this.name = "ReminderEligibilityChanged";
  }
}

function postReminder(
  env: ReminderEnv,
  transport: DiscordFetch,
  row: Due,
  target: { readonly channelId: string; readonly replyTo: string | null; readonly viaDm: boolean },
  now: string,
  claimedAt: string,
): Effect.Effect<void, D1Failed, ReminderDeliveryStores> {
  return Effect.gen(function* () {
    const jobId = reminderJobKey(row.id, target.viaDm);

    const ledger = postOnceLedger({
      now: () => now,
      readResultRef: () => Effect.flatMap(ReminderStore, store => store.readDeliveryRef(row.id, target.viaDm)),
      setResultRef: (_id, ref) => Effect.flatMap(
        Effect.flatMap(ReminderStore, store => store.setDeliveryRef(row.id, target.viaDm, ref, claimedAt)),
        saved => saved
          ? Effect.void
          : Effect.fail(failReminder("reminders.setDeliveryRef", new ReminderEligibilityChanged())),
      ),
      fence: reminderPostOnceFence(row.id, claimedAt),
    });

    const message: DiscordMessagePayload = {
      content: reminderText(row, target.viaDm, row.channel_id),
      allowed_mentions: { parse: [], users: [row.member_id], replied_user: true },
    };

    yield* Effect.mapError(postOnce({ jobId, jobKey: jobId, channelId: target.channelId, message }, {
      ledger,
      transport: {
        listMessages: (id, limit, options) => adminDiscord(env, transport, discordMessagesPath(id, limit, options)).pipe(
          Effect.flatMap(decoded(decodeRecoveryMessages)),
        ),
        createMessage: (id, payload) => Effect.gen(function* () {
          const eligible = yield* Effect.flatMap(ReminderStore, store => store.readDue(row.id, claimedAt)).pipe(
            Effect.mapError(error => toError(error.cause)),
          );

          if (eligible === null || eligible.channel_ref !== null || eligible.dm_ref !== null) {
            return yield* Effect.fail(new ReminderEligibilityChanged());
          }

          const body = target.replyTo === null ? payload : { ...payload, message_reference: { message_id: target.replyTo, fail_if_not_exists: false } };

          return yield* adminDiscord(env, transport, `/channels/${id}/messages`, "POST", decodeJson(body)).pipe(
            Effect.flatMap(decoded(decodeRecoveryMessage)),
          );
        }),
        isRefusal: error => error instanceof AdminHttpError && isDefiniteRefusalStatus(error.status),
        verifyHistoryReadable: createHistoryReadabilityVerifier({
          guildId: env.DISCORD_GUILD_ID,
          botUserId: env.DISCORD_APPLICATION_ID,
          getResponse: path => adminDiscord(env, transport, path),
          isAccessError: error => error instanceof AdminHttpError && isHistoryAccessStatus(error.status),
        }),
      },
      botUserId: env.DISCORD_APPLICATION_ID,
    }), cause => failReminder("reminders.postOnce", cause));
  });
}

const dmChannel = (env: ReminderEnv, transport: DiscordFetch, memberId: string) =>
  adminDiscord(env, transport, "/users/@me/channels", "POST", { recipient_id: memberId }).pipe(
    Effect.flatMap(decoded(value => decodeDmChannel(value).id)),
  );

function permanent(status: number | null): boolean {
  return status !== null && [400, 403, 404].includes(status);
}

function failWithAttempts(id: string, attempts: number, now: string, claimedAt: string): Effect.Effect<boolean, D1Failed, ReminderStore> {
  return Effect.flatMap(ReminderStore, store => store.failWithAttempts(id, attempts, now, claimedAt)).pipe(
    Effect.tap(failed => failed
      ? Effect.sync(() => {
        console.warn(JSON.stringify({ event: "reminder_failed", id }));
      })
      : Effect.void),
  );
}

function terminalOrReceiptedOutcome(
  store: ReminderStore["Service"],
  id: string,
  claimedAt: string,
  now: string,
): Effect.Effect<Exclude<DeliveryOutcome, "retry"> | null, D1Failed> {
  return Effect.gen(function* () {
    const current = yield* store.readStatus(id);

    if (current === null) return "skipped" as const;

    if (current.status === "sent") return "sent" as const;

    if (current.status === "cancelled") return "cancelled" as const;

    if (current.status !== "open") return "skipped" as const;

    if (current.channel_ref !== null || current.dm_ref !== null) {
      if (current.claimed_at !== claimedAt) return "skipped" as const;
      const finished = yield* store.finish(id, "sent", current.channel_ref === null ? "dm" : "channel", now, claimedAt);

      if (finished) return "sent" as const;
      const latest = yield* store.readStatus(id);

      if (latest?.status === "sent") return "sent" as const;

      return latest?.status === "cancelled" ? ("cancelled" as const) : ("skipped" as const);
    }

    if (current.claimed_at !== claimedAt || current.member_active !== 1) return "skipped" as const;

    return null;
  });
}

function deliver(
  env: ReminderEnv,
  transport: DiscordFetch,
  row: Due,
  now: string,
  claimedAt: string,
): Effect.Effect<DeliveryOutcome, D1Failed, ReminderDeliveryStores> {
  return Effect.gen(function* () {
    const store = yield* ReminderStore;

    const settle = (): Effect.Effect<Exclude<DeliveryOutcome, "retry">, D1Failed> =>
      Effect.map(terminalOrReceiptedOutcome(store, row.id, claimedAt, now), outcome => outcome ?? "skipped");

    const finishAfterPost = (via: "channel" | "dm"): Effect.Effect<Exclude<DeliveryOutcome, "retry">, D1Failed> =>
      Effect.flatMap(store.finish(row.id, "sent", via, now, claimedAt), finished => finished ? Effect.succeed("sent" as const) : settle());

    const retryOrSettle = (): Effect.Effect<DeliveryOutcome, D1Failed> =>
      Effect.flatMap(store.retryLater(row.id, claimedAt), retried => retried ? Effect.succeed("retry" as const) : settle());

    const failOrSettle = (attempts: number): Effect.Effect<Exclude<DeliveryOutcome, "retry">, D1Failed, ReminderStore> =>
      Effect.flatMap(failWithAttempts(row.id, attempts, now, claimedAt), failed => failed ? Effect.succeed("failed" as const) : settle());

    if (row.channel_ref !== null || row.dm_ref !== null) {
      return yield* finishAfterPost(row.channel_ref === null ? "dm" : "channel");
    }

    const channelJobKey = reminderJobKey(row.id, false);
    let tries = row.attempts;

    if (tries < CHANNEL_TRIES) {
      const preChannel = yield* terminalOrReceiptedOutcome(store, row.id, claimedAt, now);

      if (preChannel !== null) return preChannel;

      const hadChannelAttempt = yield* hasPostOnceAttempt(channelJobKey, row.channel_id);

      const channelResult = yield* Effect.gen(function* () {
        yield* postReminder(env, transport, row, { channelId: row.channel_id, replyTo: row.message_id, viaDm: false }, now, claimedAt);

        return yield* finishAfterPost("channel");
      }).pipe(
        Effect.catch(failure => Effect.gen(function* () {
          const error = failure.cause;
          tries++;

          const settled = yield* terminalOrReceiptedOutcome(store, row.id, claimedAt, now);

          if (settled !== null) return settled;

          const attemptOpen = hadChannelAttempt || (yield* hasPostOnceAttempt(channelJobKey, row.channel_id));
          const refused = error instanceof AdminHttpError && permanent(error.status);

          if (!refused && tries < CHANNEL_TRIES) return yield* retryOrSettle();

          if (attemptOpen || error instanceof PostOnceError) return yield* failOrSettle(tries);

          const nextAttempts = Math.max(tries, CHANNEL_TRIES);
          const updated = yield* store.setAttempts(row.id, nextAttempts, claimedAt);

          if (!updated) return yield* settle();

          tries = nextAttempts;

          return null;
        })),
      );

      if (channelResult !== null) return channelResult;
    } else if (yield* hasPostOnceAttempt(channelJobKey, row.channel_id)) {
      const settled = yield* terminalOrReceiptedOutcome(store, row.id, claimedAt, now);

      if (settled !== null) return settled;

      return yield* failOrSettle(tries);
    }

    const beforeDm = yield* terminalOrReceiptedOutcome(store, row.id, claimedAt, now);

    if (beforeDm !== null) return beforeDm;

    return yield* Effect.gen(function* () {
      const dmId = yield* dmChannel(env, transport, row.member_id).pipe(discordFailed("reminders.dmChannel"));

      const beforeDmPost = yield* terminalOrReceiptedOutcome(store, row.id, claimedAt, now);

      if (beforeDmPost !== null) return beforeDmPost;

      yield* postReminder(env, transport, row, { channelId: dmId, replyTo: null, viaDm: true }, now, claimedAt);

      return yield* finishAfterPost("dm");
    }).pipe(
      Effect.catch(failure => Effect.gen(function* () {
        const error = failure.cause;
        tries++;

        const settled = yield* terminalOrReceiptedOutcome(store, row.id, claimedAt, now);

        if (settled !== null) return settled;

        if (permanent(error instanceof AdminHttpError ? error.status : null) || tries >= DM_TRIES) {
          return yield* failOrSettle(tries);
        }

        return yield* retryOrSettle();
      })),
    );
  });
}

export function runReminders(env: ReminderEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, ReminderDeliveryStores> {
  const stale = new Date(Date.parse(now) - LEASE_MS).toISOString();

  return Effect.gen(function* () {
    const store = yield* ReminderStore;
    const dueIds = yield* store.listDueIds(now, stale, BATCH);
    let sent = 0;
    let failed = 0;
    let cancelled = 0;
    let skipped = 0;

    for (const id of dueIds) {
      if (!(yield* store.claim(id, now, stale))) continue;
      const raw = yield* store.readDue(id, now);

      if (raw === null) {
        skipped++;
        continue;
      }

      const row = yield* Effect.try({ try: () => decodeDueRow(raw), catch: cause => failReminder("reminders.decodeDue", cause) });
      const outcome = yield* deliver(env, transport, row, now, now);

      if (outcome === "sent") sent++;

      if (outcome === "failed") failed++;

      if (outcome === "cancelled") cancelled++;

      if (outcome === "skipped") skipped++;
    }

    if (dueIds.length > 0) console.info(JSON.stringify({ event: "reminders_run", due: dueIds.length, sent, failed, cancelled, skipped }));
  });
}
