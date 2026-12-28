import * as Effect from "effect/Effect";
import { Temporal } from "@js-temporal/polyfill";
import * as Schema from "effect/Schema";
import { toError } from "@tiger/core/error";
import {
  discordHttpError,
  DiscordHttpError,
  discordMessagesPath,
  isDefiniteRefusalStatus,
  postOnce,
  PostOnceError,
  recoverPostOnce,
  type DiscordFetch,
  type DiscordMessagePayload,
  type DiscordMessageTransport,
} from "@tiger/core/discord";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { recoverEffectVoid, recoverEffectWith } from "./background-failures.ts";
import { recordWithdrawal } from "./raid-signup-evidence.ts";
import { raidEventId } from "./events-raid-record.ts";
import { declineRaid, resolveCommandRaids } from "./domain/raid-commands.ts";
import type { EventNamespace } from "./events-object.ts";
import type { RaidCommandRecord } from "./stores/raid-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventProjectionStore } from "./stores/event-projection-store.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RaidCommandStore } from "./stores/raid-command-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { RosterStore } from "./stores/roster-store.ts";
import {
  SignupStore,
  signupNudgePostOnceFence,
  type SignupReminderCandidate,
  type StaleSendingReminderRow,
} from "./stores/signup-store.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput, type CommandInput } from "./command-context.ts";
import { responseForSignup, signupAdd, signupWithdraw, type SignupServicesContext } from "./raid-commands.ts";
import { resolveSignupDeadline } from "./raid-event-signup.ts";
import { decoded, discordFailed } from "./discord-calls.ts";
import {
  clearPostOnceAttempts,
  createHistoryReadabilityVerifier,
  hasPostOnceAttempt,
  isHistoryAccessStatus,
  postOnceLedger,
  recoveryMessageSchema,
  sendDiscordRequest,
} from "./discord-rest.ts";

export const REMINDER_HOUR_LOCAL = 18;

export const MAX_ATTEMPTS = 3;

export const STALE_SENDING_MS = 5 * 60_000;

const MAX_SENDS_PER_RUN = 12;

const MAX_RECOVERIES_PER_RUN = 24;

const LOOKAHEAD_DAYS = 16;

const SCOPE = "nudge";

const DEFAULT_BOT_ID = "100000000000000001";

type SignupReminderRunStores = PostOnceStore | RaidStore | SignupStore;

type NudgeComponentStores =
  | BotLogStore
  | EventAccessStore
  | EventProjectionStore
  | EventRaidStore
  | RaidCommandStore
  | RaidStore
  | RosterStore
  | SignupStore;

export interface ReminderEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly FORM_SECRET: string;
  readonly DISCORD_APPLICATION_ID?: string | undefined;
  readonly DISCORD_GUILD_ID?: string | undefined;
  readonly EVENT_OBJECT?: EventNamespace | undefined;
}

class SignupReminderIneligible extends Error {
  constructor() {
    super("Signup reminder is no longer eligible");
    this.name = "SignupReminderIneligible";
  }
}

export function signupNudgeJobKey(raidId: number, memberId: string): string {
  return `signup-nudge:${raidId}:${memberId}`;
}

export function reminderOpensAt(raid: RaidCommandRecord): string | null {
  if (!raid.is_optional) return Temporal.Instant.from(raid.starts_at).subtract({ hours: 24 }).toString();
  const cutoff = resolveSignupDeadline(raid, GUILD_TIME_ZONE);

  if (cutoff === null) return null;
  const day = Temporal.Instant.from(cutoff).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().subtract({ days: 1 });

  return day.toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: { hour: REMINDER_HOUR_LOCAL } }).toInstant().toString();
}

const decodeDmChannel = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeRecoveryMessage = Schema.decodeUnknownSync(recoveryMessageSchema);

const decodeRecoveryMessages = Schema.decodeUnknownSync(Schema.Array(recoveryMessageSchema));

const discordCall = (
  env: ReminderEnv,
  transport: DiscordFetch,
  method: "GET" | "POST",
  path: string,
  body?: DiscordMessagePayload | { readonly recipient_id: string },
) =>
  sendDiscordRequest(env, transport, method, path, body).pipe(
    Effect.flatMap(response => response.ok ? Effect.succeed(response) : Effect.flatMap(Effect.promise(() => discordHttpError(response)), Effect.fail)),
  );

const openDmChannel = (env: ReminderEnv, transport: DiscordFetch, userId: string) =>
  discordCall(env, transport, "POST", "/users/@me/channels", { recipient_id: userId }).pipe(
    Effect.flatMap(decoded(decodeDmChannel)),
    Effect.map(channel => channel.id),
  );

function reminderTransport(
  env: ReminderEnv,
  transport: DiscordFetch,
  beforePost?: () => Effect.Effect<void, Error, RaidStore | SignupStore>,
): DiscordMessageTransport<RaidStore | SignupStore> {
  const botUserId = env.DISCORD_APPLICATION_ID ?? DEFAULT_BOT_ID;
  const guildId = env.DISCORD_GUILD_ID ?? "";

  return {
    listMessages: (channelId, limit, options) =>
      discordCall(env, transport, "GET", discordMessagesPath(channelId, limit, options)).pipe(
        Effect.flatMap(decoded(decodeRecoveryMessages)),
      ),
    createMessage: (channelId, payload) => Effect.gen(function* () {
      if (beforePost !== undefined) yield* beforePost();

      return yield* discordCall(env, transport, "POST", `/channels/${encodeURIComponent(channelId)}/messages`, payload).pipe(
        Effect.flatMap(decoded(decodeRecoveryMessage)),
      );
    }),
    isRefusal: error =>
      error instanceof SignupReminderIneligible
      || (error instanceof DiscordHttpError && isDefiniteRefusalStatus(error.status)),
    verifyHistoryReadable: createHistoryReadabilityVerifier({
      guildId,
      botUserId,
      getResponse: path => discordCall(env, transport, "GET", path),
      isAccessError: error => error instanceof DiscordHttpError && isHistoryAccessStatus(error.status),
    }),
  };
}

export async function reminderMessage(raid: RaidCommandRecord, cutoff: string, secret: string): Promise<DiscordMessagePayload> {
  const start = Math.floor(Date.parse(raid.starts_at) / 1_000);
  const closes = Math.floor(Date.parse(cutoff) / 1_000);
  const name = raid.title.trim() === "" ? raid.instance : raid.title.trim();
  const reference = String(raid.id);

  if (!raid.is_optional) {
    return {
      content: `**${name}** starts <t:${start}:F> (<t:${start}:R>).\n\nCan you make it? Choose **Confirm** or **Away for this raid** by <t:${closes}:F>.\n\n-# You can turn off signup reminders at any time.`,
      components: [{ type: 1, components: [
        { type: 2, style: 3, label: "Confirm", custom_id: await signCommandId(SCOPE, "in", reference, secret) },
        { type: 2, style: 2, label: "Away for this raid", custom_id: await signCommandId(SCOPE, "away", reference, secret) },
      ] }],
      allowed_mentions: { parse: [] },
    };
  }

  return {
    content: `**${name}** starts <t:${start}:F> (<t:${start}:R>).\n\nYou're signed up — can you still make it? Choose **Confirm** or **I'm out** by <t:${closes}:F>.\n\n-# You can turn off signup reminders at any time.`,
    components: [{ type: 1, components: [
      { type: 2, style: 3, label: "Confirm", custom_id: await signCommandId(SCOPE, "in", reference, secret) },
      { type: 2, style: 2, label: "I'm out", custom_id: await signCommandId(SCOPE, "out", reference, secret) },
    ] }],
    allowed_mentions: { parse: [] },
  };
}

function isPermanent(error: DiscordHttpError | null): boolean {
  return error !== null && error.status >= 400 && error.status < 500 && error.status !== 429;
}

function failureDetail(error: DiscordHttpError | PostOnceError | null): string {
  if (error instanceof DiscordHttpError) return `discord ${error.status}${error.code === null ? "" : ` code ${error.code}`}`;

  if (error instanceof PostOnceError) return `post_once_${error.reason}`;

  return "no answer from discord";
}

type RecoveryAttempt =
  | { readonly kind: "ok"; readonly ref: string | null }
  | { readonly kind: "error"; readonly error: Error };

function resolveAuthoritativeRaid(env: ReminderEnv, raid: RaidCommandRecord): Effect.Effect<RaidCommandRecord | null, never> {
  if (raid.event_id === undefined || raid.event_id === null || env.EVENT_OBJECT === undefined) {
    return Effect.succeed(raid);
  }

  const objects = env.EVENT_OBJECT;
  const eventId = raid.event_id;

  return recoverEffectWith(
    "signup_reminder",
    "read_authoritative_raid",
    () => null,
    Effect.tryPromise({
      try: () => objects.getByName(eventId).read(),
      catch: cause => cause,
    }).pipe(
      Effect.map(event => event === null
        ? null
        : {
          ...raid,
          starts_at: event.startsAt,
          ends_at: event.endsAt,
          signup_closes_at: event.signupClosesAt,
        }),
    ),
  );
}

function recoverOneStale(
  env: ReminderEnv,
  transport: DiscordFetch,
  row: StaleSendingReminderRow,
  now: string,
): Effect.Effect<void, D1Failed, PostOnceStore | RaidStore | SignupStore> {
  return Effect.gen(function* () {
    const signups = yield* SignupStore;
    const postOnceStore = yield* PostOnceStore;
    const claimGeneration = yield* signups.claimStaleReminder(row.raid_id, row.member_id, row.claim_generation, now);

    if (claimGeneration === null) return;
    const jobKey = signupNudgeJobKey(row.raid_id, row.member_id);
    const fence = signupNudgePostOnceFence(row.raid_id, row.member_id, claimGeneration);

    if (row.result_ref !== null) {
      yield* signups.finalizeReceiptedReminder(row.raid_id, row.member_id, row.result_ref, claimGeneration, now);
      yield* recoverEffectVoid("signup_reminder", "record_recovered_receipt", postOnceStore.recordReceipt(jobKey, row.result_ref, now));
      yield* recoverEffectVoid("signup_reminder", "clear_recovered_attempts", clearPostOnceAttempts(jobKey, fence));

      return;
    }

    const receipt = yield* postOnceStore.readReceipt(jobKey);

    if (receipt !== null) {
      yield* signups.finalizeReceiptedReminder(row.raid_id, row.member_id, receipt, claimGeneration, now);
      yield* recoverEffectVoid("signup_reminder", "clear_receipted_attempts", clearPostOnceAttempts(jobKey, fence));

      return;
    }

    if (row.dm_channel_id === null) {
      if (row.claimed_at === null) return;
      const nextState = row.attempts >= MAX_ATTEMPTS ? "failed" : "retry";

      yield* signups.markReminderFailed(row.raid_id, row.member_id, nextState, "expired_claim", claimGeneration, now);

      return;
    }

    const hadAttempt = yield* hasPostOnceAttempt(jobKey, row.dm_channel_id);

    if (!hadAttempt) {
      const nextState = row.attempts >= MAX_ATTEMPTS ? "failed" : "retry";

      yield* signups.markReminderFailed(row.raid_id, row.member_id, nextState, "expired_claim", claimGeneration, now);

      return;
    }

    const ledger = postOnceLedger({
      now: () => now,
      fence,
      readResultRef: () => signups.readResultRef(row.raid_id, row.member_id),
      setResultRef: (_id, ref) => Effect.flatMap(
        signups.setResultRef(row.raid_id, row.member_id, ref, claimGeneration, now),
        saved => saved ? Effect.void : Effect.fail(new D1Failed({ operation: "signup-reminders.recover.setResultRef", cause: new Error("Claim lost") })),
      ),
    });

    const recovered = yield* recoverPostOnce(
      { jobId: jobKey, jobKey, channelId: row.dm_channel_id },
      {
        ledger,
        transport: reminderTransport(env, transport),
        botUserId: env.DISCORD_APPLICATION_ID ?? DEFAULT_BOT_ID,
      },
    ).pipe(
      Effect.map((ref): RecoveryAttempt => ({ kind: "ok", ref })),
      Effect.catch((error): Effect.Effect<RecoveryAttempt> => Effect.succeed({ kind: "error", error: toError(error) })),
    );

    if (recovered.kind === "ok") {
      if (recovered.ref !== null) {
        yield* signups.finalizeReceiptedReminder(row.raid_id, row.member_id, recovered.ref, claimGeneration, now);
        yield* recoverEffectVoid("signup_reminder", "record_post_once_receipt", postOnceStore.recordReceipt(jobKey, recovered.ref, now));
      } else {
        const nextState = row.attempts >= MAX_ATTEMPTS ? "failed" : "retry";

        yield* signups.markReminderFailed(row.raid_id, row.member_id, nextState, "expired_claim", claimGeneration, now);
      }

      return;
    }

    if (recovered.error instanceof PostOnceError && recovered.error.reason === "incomplete") {
      return;
    }

    if (recovered.error instanceof PostOnceError) {
      yield* signups.markReminderFailed(row.raid_id, row.member_id, "failed", failureDetail(recovered.error), claimGeneration, now);
    }
  });
}

function recoverStaleSendingReminders(
  env: ReminderEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, PostOnceStore | RaidStore | SignupStore> {
  const staleBefore = new Date(Date.parse(now) - STALE_SENDING_MS).toISOString();

  return Effect.gen(function* () {
    const signups = yield* SignupStore;
    const stale = yield* signups.listStaleSendingReminders(staleBefore, MAX_RECOVERIES_PER_RUN);

    for (const row of stale) {
      yield* recoverEffectVoid("signup_reminder", "recover_stale_reminder", recoverOneStale(env, transport, row, now));
    }
  });
}

function remindOne(
  env: ReminderEnv,
  transport: DiscordFetch,
  raid: RaidCommandRecord,
  member: SignupReminderCandidate,
  message: DiscordMessagePayload,
  now: string,
  localDate: string,
  clock: () => string,
): Effect.Effect<boolean, D1Failed, PostOnceStore | RaidStore | SignupStore> {
  return Effect.gen(function* () {
    const signups = yield* SignupStore;
    const postOnceStore = yield* PostOnceStore;
    const claimGeneration = yield* signups.claimReminder(raid, member, now, localDate);

    if (claimGeneration === null) return false;
    const jobKey = signupNudgeJobKey(raid.id, member.id);
    const fence = signupNudgePostOnceFence(raid.id, member.id, claimGeneration);

    const dmChannelId = yield* openDmChannel(env, transport, member.id).pipe(
      discordFailed("signup-reminders.openDm"),
      Effect.catch(failed => Effect.gen(function* () {
        const error = failed.cause instanceof DiscordHttpError ? failed.cause : null;
        const attempts = (member.attempts ?? 0) + 1;
        const final = isPermanent(error) || attempts >= MAX_ATTEMPTS;

        yield* signups.markReminderFailed(raid.id, member.id, final ? "failed" : "retry", failureDetail(error), claimGeneration, now);
        console.warn(JSON.stringify({ event: "signup_reminder", outcome: final ? "failed" : "retry", raid: raid.id, attempts, detail: failureDetail(error) }));

        return null;
      })),
    );

    if (dmChannelId === null) return true;

    if (!(yield* signups.saveDmChannel(raid.id, member.id, dmChannelId, claimGeneration, now))) {
      return true;
    }

    const ledger = postOnceLedger({
      now: () => now,
      fence,
      readResultRef: () => signups.readResultRef(raid.id, member.id),
      setResultRef: (_id, ref) => Effect.flatMap(
        signups.setResultRef(raid.id, member.id, ref, claimGeneration, now),
        saved => saved ? Effect.void : Effect.fail(new D1Failed({ operation: "signup-reminders.setResultRef", cause: new Error("Claim lost") })),
      ),
    });

    const sendTransport = reminderTransport(env, transport, () => Effect.gen(function* () {
      const checkNow = clock();

      const latestStored = (yield* resolveCommandRaids(String(raid.id), checkNow, GUILD_TIME_ZONE, "").pipe(
        Effect.mapError(error => toError(error.cause)),
      ))[0];

      if (latestStored === undefined) return yield* Effect.fail(new SignupReminderIneligible());
      const currentRaid = yield* resolveAuthoritativeRaid(env, latestStored);

      if (currentRaid === null) return yield* Effect.fail(new SignupReminderIneligible());
      const currentOpens = reminderOpensAt(currentRaid);
      const currentClose = resolveSignupDeadline(currentRaid, GUILD_TIME_ZONE);

      if (
        currentOpens === null
        || currentClose === null
        || Date.parse(checkNow) < Date.parse(currentOpens)
        || Date.parse(checkNow) >= Date.parse(currentClose)
      ) {
        return yield* Effect.fail(new SignupReminderIneligible());
      }

      const stillEligible = yield* signups.isReminderEligible(raid, member.id, localDate, claimGeneration).pipe(
        Effect.mapError(error => toError(error.cause)),
      );

      if (!stillEligible) return yield* Effect.fail(new SignupReminderIneligible());
    }));

    const sentRef = yield* postOnce(
      { jobId: jobKey, jobKey, channelId: dmChannelId, message },
      {
        ledger,
        transport: sendTransport,
        botUserId: env.DISCORD_APPLICATION_ID ?? DEFAULT_BOT_ID,
      },
    ).pipe(
      Effect.map((ref): string | null => ref),
      Effect.catch(cause => Effect.gen(function* () {
        if (cause instanceof SignupReminderIneligible) {
          yield* recoverEffectVoid("signup_reminder", "mark_ineligible_failed", signups.markReminderFailed(raid.id, member.id, "failed", "ineligible", claimGeneration, now));

          return null;
        }

        if (cause instanceof PostOnceError) {
          if (cause.reason !== "incomplete") {
            yield* recoverEffectVoid("signup_reminder", "mark_post_once_failed", signups.markReminderFailed(raid.id, member.id, "failed", failureDetail(cause), claimGeneration, now));
          }

          console.warn(JSON.stringify({ event: "signup_reminder", outcome: "failed", raid: raid.id, attempts: (member.attempts ?? 0) + 1, detail: failureDetail(cause) }));

          return null;
        }

        const error = cause instanceof DiscordHttpError ? cause : null;
        const attempts = (member.attempts ?? 0) + 1;
        const final = isPermanent(error) || attempts >= MAX_ATTEMPTS;

        yield* signups.markReminderFailed(raid.id, member.id, final ? "failed" : "retry", failureDetail(error), claimGeneration, now);
        console.warn(JSON.stringify({ event: "signup_reminder", outcome: final ? "failed" : "retry", raid: raid.id, attempts, detail: failureDetail(error) }));

        return null;
      })),
    );

    if (sentRef === null) return true;

    yield* recoverEffectVoid("signup_reminder", "record_sent_receipt", postOnceStore.recordReceipt(jobKey, sentRef, now));

    yield* signups.markReminderSent(raid.id, member.id, claimGeneration, now).pipe(
      Effect.catch(() => Effect.sync(() => {
        console.warn(JSON.stringify({ event: "signup_reminder", outcome: "sent_unrecorded", raid: raid.id }));
      })),
    );

    return true;
  });
}

export function runSignupReminders(env: ReminderEnv, now: string, transport: DiscordFetch, clock: () => string = () => now): Effect.Effect<number, D1Failed, SignupReminderRunStores> {
  let until: string;

  try {
    until = Temporal.Instant.from(now).add({ hours: LOOKAHEAD_DAYS * 24 }).toString();
  } catch (cause) {
    return Effect.fail(new D1Failed({ operation: "signup-reminders.parseNow", cause }));
  }

  return Effect.gen(function* () {
    yield* recoverStaleSendingReminders(env, now, transport);

    const signups = yield* SignupStore;
    const ids = yield* signups.listUpcomingReminderRaidIds(now, until);
    let tried = 0;

    for (const id of ids) {
      if (tried >= MAX_SENDS_PER_RUN) break;
      const storedRaid = (yield* resolveCommandRaids(String(id), now, GUILD_TIME_ZONE, ""))[0];

      if (storedRaid === undefined) continue;
      const raid = yield* resolveAuthoritativeRaid(env, storedRaid);

      if (raid === null) continue;
      const opens = reminderOpensAt(raid);
      const cutoff = resolveSignupDeadline(raid, GUILD_TIME_ZONE);

      if (opens === null || cutoff === null || Date.parse(now) < Date.parse(opens) || Date.parse(now) >= Date.parse(cutoff)) continue;
      const localDate = Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
      const message = yield* tryD1("signup-reminders.buildMessage", () => reminderMessage(raid, cutoff, env.FORM_SECRET));

      for (const member of yield* signups.listReminderCandidates(raid, localDate, MAX_ATTEMPTS, now)) {
        if (tried >= MAX_SENDS_PER_RUN) break;

        if (yield* remindOne(env, transport, raid, member, message, now, localDate, clock)) tried += 1;
      }
    }

    return tried;
  });
}

async function verifyNudge(input: CommandComponentInput, secret: string): Promise<{ readonly action: "in" | "out" | "away"; readonly raidId: number } | null> {
  const verified = await verifyCommandId(input.customId, secret);

  if (verified === null || verified.scope !== SCOPE || (verified.action !== "in" && verified.action !== "out" && verified.action !== "away") || !/^\d{1,9}$/u.test(verified.reference)) return null;

  return { action: verified.action, raidId: Number(verified.reference) };
}

function verifyDeliveryLedger(
  input: CommandComponentInput,
  raid: RaidCommandRecord,
  action: "in" | "out" | "away",
): Effect.Effect<Response | null, D1Failed, SignupStore> {
  return Effect.gen(function* () {
    if (action === "away" && raid.is_optional === 1) {
      return commandReply("That reminder button doesn't match this raid.");
    }

    if (action === "out" && raid.is_optional === 0) {
      return commandReply("That reminder button doesn't match this raid.");
    }

    if (input.guildId !== undefined && input.guildId !== null) {
      return commandReply("Use this reminder button from your direct messages.");
    }

    const signups = yield* SignupStore;
    const { byRef, byMember } = yield* signups.readNudgeDelivery(raid.id, input.actorId, input.channelId, input.messageId);

    if (byRef !== null && byRef.member_id !== input.actorId) {
      return commandReply("That reminder button belongs to another member.");
    }

    if (byMember === null) {
      return commandReply("This reminder button is no longer valid.");
    }

    const isLegacyDelivered = byMember.dm_channel_id === null && byMember.result_ref === null && byMember.state === "sent";

    if (isLegacyDelivered) return null;

    if (
      input.channelId === null
      || input.messageId === null
      || byMember.dm_channel_id !== input.channelId
      || byMember.result_ref !== `${input.channelId}:${input.messageId}`
    ) {
      return commandReply("This reminder button is out of date.");
    }

    return null;
  });
}

function runVerifiedNudge(input: CommandComponentInput, ctx: SignupServicesContext & { readonly env: ReminderEnv }, action: "in" | "out" | "away", raidId: number): Effect.Effect<Response, D1Failed, NudgeComponentStores> {
  return Effect.gen(function* () {
    const raid = (yield* resolveCommandRaids(String(raidId), ctx.now, GUILD_TIME_ZONE, ""))[0];

    if (raid !== undefined) {
      const rejected = yield* verifyDeliveryLedger(input, raid, action);

      if (rejected !== null) return rejected;
    }

    const path = action === "in" ? ["signup", "add"] : ["signup", "withdraw"];

    const command: CommandInput = {
      id: input.id,
      actorId: input.actorId,
      token: input.token,
      channelId: input.channelId,
      guildId: input.guildId ?? null,
      name: "signup",
      path,
      values: new Map([["raid", String(raidId)]]),
      users: {},
    };

    if (action === "in") return yield* signupAdd(command, ctx, "reminder");

    if (action === "away") return yield* signupWithdraw(command, ctx, "away");

    const before = yield* Effect.flatMap(RosterStore, store => store.readSignupState(raidId, input.actorId));

    if (before !== null || (yield* raidEventId(raidId)) !== null) return yield* signupWithdraw(command, ctx, "reminder");

    if (raid === undefined) return responseForSignup("raid_missing", 0);
    const cutoff = resolveSignupDeadline(raid, GUILD_TIME_ZONE);
    const outcome = cutoff === null ? "closed" : yield* declineRaid({ member_id: input.actorId }, raidId, ctx.now, cutoff);

    if (outcome !== "withdrawn") return responseForSignup(outcome, 0);

    yield* recordWithdrawal(raidId, input.actorId, ctx.now, "reminder");

    return commandReply("No worries, I've got you down as out. Changed your mind? Hit Confirm before signups close.");
  });
}

export async function prepareNudgeComponent(input: CommandComponentInput, ctx: SignupServicesContext & { readonly env: ReminderEnv }): Promise<Effect.Effect<Response | null, D1Failed, NudgeComponentStores>> {
  const verified = await verifyNudge(input, ctx.env.FORM_SECRET);

  return verified === null ? Effect.succeed(null) : runVerifiedNudge(input, ctx, verified.action, verified.raidId);
}
