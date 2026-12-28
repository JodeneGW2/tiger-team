import { ROSTER_PROPOSAL_MINUTES } from "./capabilities/raid-common.ts";
import { addMinutes } from "./stores/iso-millis.ts";
import { sha256Hex } from "./sha256-hex.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { askAboutRoster, questionModal } from "./discord-roster-question.ts";
import { privateReport, proposalEmbed, reportButtons } from "./discord-roster-cards.ts";
import { renderRun, renderRunDm } from "./bounty-messages.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { isSeatRole, SEAT_ROLES } from "@tiger/core/seat-board";
import { applyRaidSignup, applyRaidWithdrawal, type RaidEventSignupStores, type RaidSignupDecision, type RaidSignupActionSource, type RaidSignupServicesEnv } from "./raid-event-signup.ts";
import { rosterChannel, rosterReminderCurrent } from "./roster-reminders.ts";
import { rosterPostTime } from "./events-domain.ts";
import { raidEventId } from "./events-raid-record.ts";
import { bullets, fitCount, fitRows, section } from "./discord-format.ts";
import { postName } from "./game-name.ts";
import { cancelRaidEvent } from "./events-runs.ts";
import { recoverEffectVoid, recoverEffectWith } from "./background-failures.ts";
import { queueChannelMessage } from "./raid-post-queue.ts";
import type { EventNamespace } from "./events-object.ts";
import { AgentUsageStore } from "./stores/agent-usage-store.ts";
import { BotHistoryStore } from "./stores/bot-history-store.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { BountyStore } from "./stores/bounty-store.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventProjectionStore } from "./stores/event-projection-store.ts";
import { PrepDraftStore } from "./stores/prep-draft-store.ts";
import { guildDay, logBotEvent, memberLabel } from "./bot-log.ts";
import { guildLocalDateOrPrefix } from "./stores/guild-date.ts";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { IgnoredArguments } from "./capabilities/effect-parameters.ts";
import {
  buildRosterProposal,
  cancelRaid,
  claimRosterProposalCardIntent,
  confirmRosterProposal,
  createProposalAction,
  formatAmbiguousRaidChoices,
  isRosterProposalCardCurrent,
  listPendingRosterProposalCardIntents,
  proposalAction,
  raidWriteSelectionMessage,
  readAttendance,
  readConfirmedProposalId,
  readConfirmedRoster,
  readRaid,
  readRoster,
  readRosterProposal,
  recordAttendance,
  resolveCommandRaids,
  resolveRaidWrite,
  resolveWithdrawalRaids,
  setRosterProposalCardIntentState,
  swapRosterProposal,
  raidIsHeld,
} from "./domain/raid-commands.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { toError } from "@tiger/core/error";
import { D1Failed, tryD1Sync as trySync, failD1, deferWork, tryD1 } from "./stores/d1.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";
import { JobsStore, jobPostOnceFence, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RaidCommandStore, RaidCommandStoreError, type RaidCharacterRow } from "./stores/raid-command-store.ts";
import { RaidStore, isAttendanceStatus, ROSTER_PROPOSAL_CARD_JOB_PREFIX, type AttendanceStatus, type CancelRaidOutcome, type RaidCommandRecord, type RaidRosterProposal, type RaidRole, type SignupOutcome } from "./stores/raid-store.ts";
import { RosterCardStore } from "./stores/roster-card-store.ts";
import { RosterStore } from "./stores/roster-store.ts";
import { SignupStore } from "./stores/signup-store.ts";
import {
  commitPostOnceResult,
  postOnce,
  PostOnceError,
  recoverPostOnce,
  DiscordHttpError,
  type DiscordButtonComponent,
  type DiscordMessagePayload,
  type DiscordMessageTransport,
  type PostOnceLedger,
  type DiscordFetch,
} from "@tiger/core/discord";
import type { PostOnceAttemptOrigin } from "@tiger/core/lifecycle/post-once";
import type { CommandComponentInput, CommandContext, CommandInput } from "./command-context.ts";
import {
  commandReply,
  integerOption,
  signCommandId,
  stringOption,
  verifyCommandId,
} from "./command-context.ts";
import { guardDiscordFetch } from "./discord-guard.ts";
import { clearPostOnceAttempts, discordMessages, discordRequest, hasPostOnceAttempt, jobLedger, postOnceAttemptOrigin, postOnceLedger } from "./discord-rest.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import { minutesLabel, roleLabel, sentenceLabel } from "./labels.ts";
import { isServingOfficer } from "./domain/members.ts";
import { professionPreviewMessage } from "./profession-reminder.ts";
import { raidCheckReport } from "./raid-check.ts";
import { discordFailed } from "./discord-calls.ts";

const RAID_POST_JOB_KINDS = ["raid_command_post", "profession_preview_dm"] as const;

const RAID_POST_JOB_KIND_NAMES: ReadonlySet<string> = new Set(RAID_POST_JOB_KINDS);

const raidPostMessageFields = {
  fallback_channel_id: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  message: looseStruct({
    content: Schema.optional(Schema.String),
    embeds: Schema.optional(Schema.Array(looseStruct({ title: Schema.optional(Schema.String), description: Schema.optional(Schema.String) }))),
    components: Schema.optional(Schema.Array(looseStruct({
      type: Schema.Literal(1),
      components: Schema.Array(looseStruct({ type: Schema.Literal(2), style: Schema.Finite, label: Schema.optional(Schema.String), custom_id: Schema.optional(Schema.String) })),
    }))),
    allowed_mentions: Schema.optional(Schema.Struct({
      parse: Schema.optional(Schema.Array(Schema.String)),
      users: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(100))),
      roles: Schema.optional(Schema.Array(Snowflake).check(Schema.isMaxLength(1))),
    })),
  }),
};

const raidPostJobSchema = Schema.Union([
  Schema.Struct({ ...raidPostMessageFields, channel_id: Schema.String.check(Schema.isMinLength(1)), recipient_id: Schema.optional(Schema.Never) }),
  Schema.Struct({ ...raidPostMessageFields, recipient_id: Schema.String.check(Schema.isMinLength(1)), channel_id: Schema.optional(Schema.Never) }),
]);

const decodeRaidPostJob = Schema.decodeUnknownSync(raidPostJobSchema);

const professionPreviewSchema = Schema.Struct({
  recipient_id: Snowflake,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_800), Schema.makeFilter(text => text.trim().length > 0)),
});

const decodeProfessionPreview = Schema.decodeUnknownSync(professionPreviewSchema, strictFields);

const decodeProfessionPreviewOption = Schema.decodeUnknownOption(professionPreviewSchema, strictFields);

const SYSTEM_ACTOR = { member_id: "raid-command" } as const;

const RAID_SCOPE = "raid";

const RAID_COMMAND_JOB_PREFIX = "raid-command";

const CARD_INTENT_BATCH_LIMIT = 25;

const CARD_INTENT_RETRY_DELAY_MS = 60_000;

export type CharacterRow = RaidCharacterRow;

type RaidCommandJobStores =
  | BountyStore
  | JobsStore
  | MembershipStore
  | PostOnceStore
  | RaidCommandStore
  | RaidStore
  | RosterCardStore;

type RaidCommandMaintenanceStores = JobsStore | PostOnceStore | RaidCommandStore | RaidStore | RosterCardStore;

type RaidSignupActionStores = BotLogStore | RaidCommandStore | RaidEventSignupStores;

type RaidCancelStores = EventAccessStore | EventRaidStore | RaidCommandStore | RaidStore;

type RaidRosterStores = EventRaidStore | JobsStore | MembershipStore | PrepDraftStore | RaidCommandStore | RaidStore;

type RaidCommandAllStores =
  | AgentUsageStore
  | BotHistoryStore
  | BotLogStore
  | BountyStore
  | EventAccessStore
  | EventProjectionStore
  | EventRaidStore
  | JobsStore
  | MembershipStore
  | PostOnceStore
  | PrepDraftStore
  | RaidCommandStore
  | RaidStore
  | RosterCardStore
  | RosterStore
  | SignupStore;

const mapRaidCommandError = <A>(program: Effect.Effect<A, D1Failed>): Effect.Effect<A, D1Failed> =>
  program.pipe(Effect.mapError(error => error.cause instanceof RaidCommandStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error));

const withRaidCommand = <A>(fn: (store: typeof RaidCommandStore.Service) => Effect.Effect<A, D1Failed>): Effect.Effect<A, D1Failed, RaidCommandStore> =>
  Effect.flatMap(RaidCommandStore, store => mapRaidCommandError(fn(store)));

export function parseRaidRole(value: string | undefined): RaidRole | null {
  return isSeatRole(value) ? value : null;
}

function parseAttendanceStatus(value: string | undefined): AttendanceStatus | null {
  return value !== undefined && isAttendanceStatus(value) ? value : null;
}

import { raidLabel } from "./raid-label.ts";

function raidStatusText(raid: RaidCommandRecord): string {
  if (raid.status === "cancelled") return `Cancelled${raid.cancel_reason === null ? "" : `: ${raid.cancel_reason}`}`;

  if (raid.status === "done") return "Complete";

  if (raid.status === "live") return "Live";

  return "Planned";
}

function describeRaid(raid: RaidCommandRecord): string {
  const start = new Date(raid.starts_at);
  const end = new Date(raid.ends_at);

  if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf())) throw new Error("Raid time is invalid");
  const format = new Intl.DateTimeFormat("en-US", { timeZone: GUILD_TIME_ZONE, dateStyle: "full", timeStyle: "short" });
  const startText = `<t:${Math.floor(start.valueOf() / 1_000)}:F>`;
  const endText = `<t:${Math.floor(end.valueOf() / 1_000)}:F>`;

  return section(raidLabel(raid), [`Raid #${raid.id}`, raidStatusText(raid), `Starts ${startText}`, `Ends ${endText}`, `Central: ${format.formatRange(start, end)}`]);
}

export function ownCharacter(actorId: string, reference: string): Effect.Effect<CharacterRow | null, D1Failed, RaidCommandStore> {
  return withRaidCommand(store => store.ownCharacter(actorId, reference));
}

export function mainCharacter(actorId: string): Effect.Effect<CharacterRow | null, D1Failed, RaidCommandStore> {
  return withRaidCommand(store => store.mainCharacter(actorId));
}

export function assignedCharacter(raidId: number, actorId: string): Effect.Effect<CharacterRow | null, D1Failed, RaidCommandStore> {
  return withRaidCommand(store => store.assignedCharacter(raidId, actorId));
}

async function contentVersion(content: string): Promise<string> {
  return (await sha256Hex(content)).slice(0, 12);
}

export type SignupServicesContext = Pick<CommandContext, "transport" | "now"> & { readonly env: RaidSignupServicesEnv };

type RaidCommandServicesContext = SignupServicesContext & {
  readonly env: OfficialRosterEnv & Pick<RaidJobEnv, "JOBS" | "FORM_SECRET" | "DISCORD_APPLICATION_ID" | "DISCORD_GUILD_ID" | "DISCORD_RAID_CHANNEL_ID"> & Parameters<typeof rosterChannel>[0];
};

type RosterControlServicesContext = Parameters<typeof askAboutRoster>[0] & Pick<CommandContext, "context"> & {
  readonly env: OfficialRosterEnv & Pick<RaidJobEnv, "JOBS" | "DISCORD_APPLICATION_ID" | "DISCORD_GUILD_ID"> & Parameters<typeof rosterChannel>[0];
};

type RaidPostJobServicesEnv = Pick<RaidJobEnv, "DISCORD_APPLICATION_ID" | "DISCORD_GUILD_ID" | "DISCORD_BOT_TOKEN"> & Partial<Pick<RaidJobEnv, "FORM_SECRET">>;

function postPublicOnce(
  ctx: Pick<CommandContext, "transport" | "now"> & { readonly env: RaidPostJobServicesEnv & Pick<RaidJobEnv, "JOBS"> },
  channelId: string,
  jobKey: string,
  payload: DiscordMessagePayload,
): Effect.Effect<string | null, D1Failed, RaidCommandJobStores> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const jobId = `${RAID_COMMAND_JOB_PREFIX}:${jobKey}`;

    const created = yield* jobs.create(SYSTEM_ACTOR, {
      id: jobId,
      job_key: jobId,
      kind: "raid_command_post",
      payload: JSON.stringify({ channel_id: channelId, message: payload }),
      now: ctx.now,
    });

    const proposalTarget = parseRosterProposalJobId(jobId);

    if (proposalTarget !== null) {
      yield* markRosterProposalCardQueued(proposalTarget.proposalId, proposalTarget.revision, ctx.now);
    }

    if (created.job.state === "done" && created.job.result_ref !== null) return created.job.result_ref;
    const queue = ctx.env.JOBS;
    yield* tryD1("raid-commands.sendJob", () => queue.send({ id: created.job.id }));
    const processed = yield* processRaidCommandJob(created.job, ctx.env, ctx.transport, () => new Date(ctx.now));

    if (!processed) return null;

    return (yield* jobs.get(SYSTEM_ACTOR, { id: created.job.id }))?.result_ref ?? null;
  });
}

interface RosterProposalJobTarget {
  readonly proposalId: string;
  readonly revision: number;
}

function rosterProposalCardSuffix(proposalId: string, revision: number): string {
  return revision === 0 ? proposalId : `${proposalId}:${revision}`;
}

function markRosterProposalCardQueued(proposalId: string, revision: number, now: string): Effect.Effect<void, D1Failed, RaidStore> {
  return setRosterProposalCardIntentState(proposalId, "queued", now, undefined, revision).pipe(
    Effect.asVoid,
    Effect.catch(error => error.cause instanceof LeaseLost ? Effect.fail(error) : Effect.void),
  );
}

function parseRosterProposalJobId(jobId: string): RosterProposalJobTarget | null {
  if (!jobId.startsWith(ROSTER_PROPOSAL_CARD_JOB_PREFIX)) return null;
  const suffix = jobId.slice(ROSTER_PROPOSAL_CARD_JOB_PREFIX.length);
  const parts = suffix.split(":");

  if (parts.length === 1) {
    const proposalId = parts[0] ?? "";

    return proposalId.length > 0 ? { proposalId, revision: 0 } : null;
  }

  if (parts.length === 2) {
    const proposalId = parts[0] ?? "";
    const rawRevision = parts[1] ?? "";

    if (proposalId.length === 0 || !/^[1-9]\d*$/u.test(rawRevision)) return null;
    const revision = Number(rawRevision);

    return Number.isSafeInteger(revision) ? { proposalId, revision } : null;
  }

  return null;
}

function rosterProposalDeliveryCurrent(jobId: string, now: string): Effect.Effect<boolean, D1Failed, RaidStore> {
  const target = parseRosterProposalJobId(jobId);

  return target === null ? Effect.succeed(false) : isRosterProposalCardCurrent(target.proposalId, target.revision, now);
}

export type RosterProposalCardQueueState = "queued" | "already_queued" | "failed";

export function ensureRosterProposalCardQueued(
  queue: Pick<RaidJobEnv["JOBS"], "send">,
  proposalId: string,
  jobId: string,
  channelId: string,
  message: DiscordMessagePayload,
  now: string,
): Effect.Effect<RosterProposalCardQueueState, D1Failed, JobsStore | RaidStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const existing = yield* jobs.get(SYSTEM_ACTOR, { id: jobId });

    const job = existing ?? (yield* jobs.create(SYSTEM_ACTOR, {
      id: jobId,
      job_key: jobId,
      kind: "raid_command_post",
      payload: JSON.stringify({ channel_id: channelId, message }),
      now,
    })).job;

    const target = parseRosterProposalJobId(jobId);

    if (target !== null && target.proposalId === proposalId) {
      yield* markRosterProposalCardQueued(proposalId, target.revision, now);
    }

    if (job.state === "failed") return "failed";

    if (job.state !== "created") return "already_queued";

    yield* tryD1("raid-commands.sendProposalCard", () => queue.send({ id: job.id }));

    yield* jobs.markEnqueued(SYSTEM_ACTOR, { id: job.id, now }).pipe(
      Effect.asVoid,
      Effect.catch(error => error.cause instanceof LeaseLost ? Effect.fail(error) : Effect.void),
    );

    return "queued";
  });
}

function surveyDeliveryAllowed(jobId: string, recipient: string | undefined, now: string): Effect.Effect<boolean, D1Failed, RaidCommandStore> {
  if (recipient === undefined) return Effect.succeed(false);
  const [kind, campaign, member] = jobId.split(":");

  if (member !== recipient) return Effect.succeed(false);

  if (kind === "survey" || kind === "survey-gm") return Effect.succeed(false);

  return withRaidCommand(store => store.isSurveyDeliveryAllowed(campaign ?? "", recipient, now));
}

const dmChannelSchema = Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) });

function isDmRefusal(error: Error): error is DiscordHttpError {
  return error instanceof DiscordHttpError && (error.code === 50007 || error.code === 50278);
}

type DestinationProbe =
  | { readonly kind: "matched"; readonly ref: string }
  | { readonly kind: "absent"; readonly error: PostOnceError }
  | { readonly kind: "refused"; readonly error: DiscordHttpError }
  | { readonly kind: "none" };

interface DirectMessageRecovery<R> {
  readonly env: Pick<RaidJobEnv, "DISCORD_APPLICATION_ID" | "DISCORD_GUILD_ID" | "DISCORD_BOT_TOKEN">;
  readonly transport: DiscordFetch<R>;
  readonly posting: JobRecord;
  readonly recipientId: string;
  readonly fallbackChannelId: string;
  readonly dmOrigin: PostOnceAttemptOrigin | null;
  readonly fallbackOrigin: PostOnceAttemptOrigin | null;
  readonly now: string;
  readonly commit: (ref: string) => Effect.Effect<void, Error, PostOnceStore | JobsStore>;
  readonly messages: DiscordMessageTransport<R>;
}

function recoverDirectMessage<R>(recovery: DirectMessageRecovery<R>): Effect.Effect<string, D1Failed, PostOnceStore | JobsStore | R> {
  const { env, transport, posting, recipientId, fallbackChannelId, dmOrigin, fallbackOrigin, now, commit, messages } = recovery;
  const fallbackKey = `${posting.job_key}:fallback`;
  const fence = jobPostOnceFence(posting.id, posting.lease);

  const probeTransport: DiscordMessageTransport<R> = {
    listMessages: messages.listMessages,
    createMessage: () => Effect.fail(new Error("Direct message recovery cannot send a message")),
    verifyHistoryReadable: messages.verifyHistoryReadable,
  };

  const probe = (jobKey: string, channelId: string, legacy: boolean): Effect.Effect<DestinationProbe, D1Failed, PostOnceStore | R> =>
    Effect.gen(function* () {
      const baseLedger = postOnceLedger({
        now: () => now,
        legacy,
        fence,
        readResultRef: () => Effect.succeed(null),
        setResultRef: () => Effect.void,
      });

      const probeLedger: PostOnceLedger<Error, PostOnceStore> = {
        ...baseLedger,
        beginAttempt: () => Effect.fail(new Error("Direct message recovery cannot begin an attempt")),
        clearAttempt: () => Effect.void,
      };

      return yield* recoverPostOnce(
        { jobId: posting.id, jobKey, channelId },
        { ledger: probeLedger, transport: probeTransport, botUserId: env.DISCORD_APPLICATION_ID },
      ).pipe(
        Effect.map((ref): DestinationProbe => ref === null ? { kind: "none" } : { kind: "matched", ref }),
        Effect.catch((error): Effect.Effect<DestinationProbe, D1Failed> => {
          if (error instanceof PostOnceError && (error.reason === "legacy_unconfirmed" || error.reason === "unconfirmed")) {
            return Effect.succeed({ kind: "absent", error });
          }

          if (jobKey === posting.job_key && isDmRefusal(error)) {
            return Effect.succeed({ kind: "refused", error });
          }

          return Effect.fail(new D1Failed({ operation: "raid-commands.recoverDirectMessage.probe", cause: error }));
        }),
      );
    });

  const fail = (cause: Error) => Effect.fail(new D1Failed({ operation: "raid-commands.recoverDirectMessage", cause }));

  return Effect.gen(function* () {
    let dmOutcome: DestinationProbe = { kind: "none" };

    if (dmOrigin !== null) {
      dmOutcome = yield* discordRequest(env, "/users/@me/channels", "POST", dmChannelSchema, { recipient_id: recipientId }, transport).pipe(
        Effect.map(channel => channel.id),
        discordFailed("raid-commands.recoverDirectMessage.openDm"),
        Effect.flatMap(id => probe(posting.job_key, id, dmOrigin === "legacy")),
        Effect.catch(failure =>
          failure.cause instanceof Error && isDmRefusal(failure.cause)
            ? Effect.succeed<DestinationProbe>({ kind: "refused", error: failure.cause })
            : Effect.fail(failure)),
      );
    }

    const checkFallback = dmOrigin === "legacy" || fallbackOrigin !== null;

    const fallbackOutcome = checkFallback
      ? yield* probe(fallbackKey, fallbackChannelId, dmOrigin === "legacy" || fallbackOrigin === "legacy")
      : { kind: "none" as const };

    if (dmOutcome.kind === "matched" && fallbackOutcome.kind === "matched") {
      return yield* fail(new PostOnceError("duplicate", "Matching bot-authored messages were found in both the DM and fallback channel"));
    }

    const winner = dmOutcome.kind === "matched"
      ? dmOutcome.ref
      : fallbackOutcome.kind === "matched"
        ? fallbackOutcome.ref
        : null;

    if (winner !== null) {
      yield* Effect.mapError(commit(winner), cause => new D1Failed({ operation: "raid-commands.recoverDirectMessage.commit", cause }));
      yield* recoverEffectVoid(
        "raid_commands_recovery",
        "clear_post_once_attempts",
        clearPostOnceAttempts(posting.job_key, fence).pipe(
          Effect.andThen(clearPostOnceAttempts(fallbackKey, fence)),
        ),
      );

      return winner;
    }

    const failed = dmOutcome.kind === "refused" || dmOutcome.kind === "absent" ? dmOutcome : fallbackOutcome;

    return yield* fail(failed.kind === "absent" || failed.kind === "refused"
      ? failed.error
      : new PostOnceError("unconfirmed", "No matching bot-authored message was found for this direct message"));
  });
}

class ObsoleteProposal extends Error {}

export function processRaidCommandJob(
  job: JobRecord,
  env: RaidPostJobServicesEnv,
  transport: DiscordFetch,
  clock: () => Date = () => new Date(),
  onClaim?: JobClaimListener,
): Effect.Effect<boolean, D1Failed, RaidCommandJobStores> {
  if (!RAID_POST_JOB_KIND_NAMES.has(job.kind)) return Effect.succeed(false);

  if (job.state === "done" || job.state === "failed") return Effect.succeed(true);

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const now = clock().toISOString();
    const working = yield* jobs.claim(SYSTEM_ACTOR, { id: job.id, now }, onClaim);

    if (working === null) return true;

    const completion = { id: working.id, attempt: working.lease, now };
    const complete = () => Effect.as(jobs.complete(SYSTEM_ACTOR, completion), true);

    const body = Effect.gen(function* () {
      if (working.kind === "raid_command_post" && working.id.startsWith("agent-eval-report:")) {
        return yield* complete();
      }

      let parsed: { readonly message: DiscordMessagePayload; readonly fallback_channel_id?: string | undefined } & (
        | { readonly channel_id: string; readonly recipient_id?: undefined }
        | { readonly recipient_id: string; readonly channel_id?: undefined }
      );

      if (working.kind === "profession_preview_dm") {
        const preview = yield* trySync("raid-commands.decodeProfessionPreview", () => decodeProfessionPreviewOption(JSON.parse(working.payload)));

        if (Option.isNone(preview) || !(yield* isServingOfficer(preview.value.recipient_id))) {
          yield* jobs.fail(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now, error: "Invalid or unauthorized profession preview recipient" });

          return true;
        }

        const secret = env.FORM_SECRET;

        if (secret === undefined) return yield* failD1("raid-commands.professionPreview", new Error("Profession preview requires the Worker form secret"));
        const message = yield* tryD1("raid-commands.professionPreviewMessage", () => professionPreviewMessage(secret, preview.value.text));
        parsed = { recipient_id: preview.value.recipient_id, message };
      } else {
        parsed = yield* trySync("raid-commands.decodeRaidPostJob", () => decodeRaidPostJob(JSON.parse(working.payload)));
      }

      if (working.id.startsWith("roster-reminder:") && !(yield* rosterReminderCurrent(working.id, now))) {
        return yield* complete();
      }

      if (working.id.startsWith("survey-invite:") || working.id.startsWith("survey:") || working.id.startsWith("survey-gm:")) {
        if (!(yield* surveyDeliveryAllowed(working.id, parsed.recipient_id, now))) {
          return yield* complete();
        }
      }

      if (working.id.startsWith("bounty-") && parsed.recipient_id !== undefined) {
        const recipientId = parsed.recipient_id;

        if (yield* withRaidCommand(store => store.isMemberArchived(recipientId))) {
          return yield* complete();
        }
      }

      if (working.id.startsWith("bounty-run:") || working.id.startsWith("bounty-dm:")) {
        const secret = env.FORM_SECRET;

        if (!secret) return yield* failD1("raid-commands.bountyMessage", new Error("Bounty Board messages need the form secret"));
        const currentEnv = { FORM_SECRET: secret };
        const id = working.id.split(":")[1] ?? "";

        const message = parsed.recipient_id === undefined
          ? yield* renderRun(currentEnv, id, true)
          : yield* renderRunDm(currentEnv, id, parsed.recipient_id, parsed.message.content?.split("\n\n")[0] ?? "", working.id.endsWith(":ready"));

        if (message === null) {
          let ref = working.result_ref;

          if (parsed.channel_id !== undefined && ref === null) {
            const posting = yield* jobs.startPosting(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

            if (posting === null) return true;
            const channelId = parsed.channel_id;
            const ledger = jobLedger(SYSTEM_ACTOR, posting.id, posting.lease, () => now);
            const ports = { ledger, transport: discordMessages(env, transport), botUserId: env.DISCORD_APPLICATION_ID };
            ref = yield* Effect.mapError(recoverPostOnce({ jobId: posting.id, jobKey: posting.job_key, channelId }, ports), cause => new D1Failed({ operation: "raid-commands.recoverBountyMessage", cause }));
          }

          yield* jobs.complete(SYSTEM_ACTOR, ref === null ? completion : { ...completion, result_ref: ref });

          return true;
        }

        parsed = { ...parsed, message };
      }

      const posting = yield* jobs.startPosting(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

      if (posting === null) return true;

      const proposal = posting.kind === "raid_command_post" && posting.id.startsWith(ROSTER_PROPOSAL_CARD_JOB_PREFIX);

      const proposalFetch = proposal
        ? guardDiscordFetch(transport, method =>
          method === "POST"
            ? Effect.flatMap(rosterProposalDeliveryCurrent(posting.id, clock().toISOString()), current =>
              current ? Effect.void : Effect.fail(new D1Failed({ operation: "raid-commands.proposalCurrent", cause: new ObsoleteProposal() })))
            : Effect.void)
        : transport;

      const messages = discordMessages(env, proposalFetch);

      const ledger = jobLedger(SYSTEM_ACTOR, posting.id, posting.lease, () => now);

      const ports = {
        ledger,
        transport: proposal
          ? { ...messages, isRefusal: (error: Error) => error instanceof ObsoleteProposal || messages.isRefusal?.(error) === true }
          : messages,
        botUserId: env.DISCORD_APPLICATION_ID,
      };

      if (proposal && !(yield* rosterProposalDeliveryCurrent(posting.id, clock().toISOString()))) {
        if (parsed.channel_id !== undefined) {
          const channelId = parsed.channel_id;
          yield* Effect.mapError(recoverPostOnce({ jobId: posting.id, jobKey: posting.job_key, channelId }, ports), cause => new D1Failed({ operation: "raid-commands.recoverObsoleteProposal", cause }));
        }

        yield* jobs.complete(SYSTEM_ACTOR, { id: posting.id, attempt: posting.lease, now });

        return true;
      }

      const existing = yield* Effect.mapError(ports.ledger.readResultRef(posting.id), cause => new D1Failed({ operation: "raid-commands.readResultRef", cause }));
      const hasDmFallback = parsed.recipient_id !== undefined && parsed.fallback_channel_id !== undefined;
      const dmOrigin = existing === null && hasDmFallback ? yield* postOnceAttemptOrigin(posting.job_key) : null;
      const fallbackOrigin = existing === null && hasDmFallback ? yield* postOnceAttemptOrigin(`${posting.job_key}:fallback`) : null;

      let result: string;

      if (existing !== null) {
        result = existing;
      } else if (parsed.recipient_id !== undefined && parsed.fallback_channel_id !== undefined && (dmOrigin === "legacy" || fallbackOrigin !== null)) {
        const recipientId = parsed.recipient_id;
        const fallbackChannelId = parsed.fallback_channel_id;

        result = yield* recoverDirectMessage({
          env,
          transport,
          posting,
          recipientId,
          fallbackChannelId,
          dmOrigin,
          fallbackOrigin,
          now,
          commit: resultRef => commitPostOnceResult({ jobId: posting.id, resultRef }, ports),
          messages: ports.transport,
        });
      } else {
        const currentParsed = parsed;

        const delivered = yield* Effect.gen(function* () {
          const channelId = currentParsed.channel_id ?? (yield* discordRequest(env, "/users/@me/channels", "POST", dmChannelSchema, { recipient_id: currentParsed.recipient_id }, transport)).id;

          return yield* postOnce({ jobId: posting.id, jobKey: posting.job_key, channelId, message: currentParsed.message }, ports);
        }).pipe(
          Effect.mapError(cause => new D1Failed({ operation: "raid-commands.deliver", cause })),
          Effect.map((ref): { readonly kind: "sent"; readonly ref: string } | { readonly kind: "done" } => ({ kind: "sent", ref })),
          Effect.catch((error): Effect.Effect<{ readonly kind: "sent"; readonly ref: string } | { readonly kind: "done" }, D1Failed, JobsStore | PostOnceStore | RaidStore> => Effect.gen(function* () {
            const cause = error.cause;

            if (cause instanceof ObsoleteProposal) {
              yield* jobs.complete(SYSTEM_ACTOR, { id: posting.id, attempt: posting.lease, now });

              return { kind: "done" };
            }

            if (currentParsed.recipient_id === undefined || !(cause instanceof Error && isDmRefusal(cause))) return yield* Effect.fail(error);

            if (yield* hasPostOnceAttempt(posting.job_key)) return yield* Effect.fail(error);

            if (currentParsed.fallback_channel_id === undefined) {
              if ((yield* jobs.complete(SYSTEM_ACTOR, { id: posting.id, attempt: posting.lease, now })) === null) {
                return yield* failD1("raid-commands.refusedDmComplete", new Error("Refused DM completion was not stored"));
              }

              return { kind: "done" };
            }

            const fallbackChannelId = currentParsed.fallback_channel_id;

            const ref = yield* Effect.mapError(postOnce({ jobId: posting.id, jobKey: `${posting.job_key}:fallback`, channelId: fallbackChannelId, message: currentParsed.message }, ports), cause => new D1Failed({ operation: "raid-commands.deliverFallback", cause }));

            return { kind: "sent", ref };
          })),
        );

        if (delivered.kind === "done") return true;
        result = delivered.ref;
      }

      if ((yield* jobs.complete(SYSTEM_ACTOR, { id: posting.id, attempt: posting.lease, result_ref: result, now })) === null) {
        return yield* failD1("raid-commands.complete", new Error("Raid post completion was not stored"));
      }

      return true;
    });

    return yield* body.pipe(
      Effect.catch(error => jobs.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now }).pipe(
        Effect.andThen(Effect.fail(error)),
      )),
    );
  });
}

export function queueProfessionPreview(
  env: Pick<RaidJobEnv, "JOBS">,
  key: string, recipientId: string, text: string,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> {
  let payload: typeof professionPreviewSchema.Type;

  try {
    payload = decodeProfessionPreview({ recipient_id: recipientId, text });
  } catch (cause) {
    return Effect.fail(new D1Failed({ operation: "raid-commands.queueProfessionPreview", cause }));
  }

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const jobId = "professions-preview:" + key;
    const created = yield* jobs.create(SYSTEM_ACTOR, { id: jobId, job_key: jobId, kind: "profession_preview_dm", payload: JSON.stringify(payload), now });
    const queue = env.JOBS;

    if (created.created) yield* tryD1("raid-commands.sendProfessionPreview", () => queue.send({ id: created.job.id }));
  });
}

export type RaidCommandMaintenanceEnv = Pick<RaidJobEnv, "JOBS"> & {
  readonly FORM_SECRET?: string | undefined;
};

function recoverRosterProposalCards(env: RaidCommandMaintenanceEnv, now: string): Effect.Effect<ReadonlySet<string>, D1Failed, RaidCommandMaintenanceStores> {
  return Effect.gen(function* () {
    const attemptedJobIds = new Set<string>();
    const candidates = yield* listPendingRosterProposalCardIntents(now, CARD_INTENT_BATCH_LIMIT, CARD_INTENT_RETRY_DELAY_MS);
    const jobs = yield* JobsStore;
    const secret = env.FORM_SECRET;
    let warnedMissingSecret = false;

    for (const candidate of candidates) {
      const suffix = rosterProposalCardSuffix(candidate.id, candidate.revision);
      const jobId = ROSTER_PROPOSAL_CARD_JOB_PREFIX + suffix;
      let claimedAttempt: number | null = null;

      yield* Effect.gen(function* () {
        const existingJob = yield* jobs.get(SYSTEM_ACTOR, { id: jobId });

        if (existingJob !== null) {
          yield* setRosterProposalCardIntentState(candidate.id, "queued", now, undefined, candidate.revision);

          return;
        }

        if (candidate.card_channel_id === null || !(yield* isRosterProposalCardCurrent(candidate.id, candidate.revision, now))) {
          yield* setRosterProposalCardIntentState(candidate.id, "skipped", now, undefined, candidate.revision);

          return;
        }

        if (candidate.card_intent_attempts >= MAX_JOB_ATTEMPTS) {
          yield* setRosterProposalCardIntentState(candidate.id, "failed", now, candidate.card_intent_attempts, candidate.revision);

          return;
        }

        if (secret === undefined || secret === "") {
          if (!warnedMissingSecret) {
            warnedMissingSecret = true;
            console.warn(JSON.stringify({ event: "roster_proposal_card_recovery", outcome: "missing_secret" }));
          }

          return;
        }

        const claimed = yield* claimRosterProposalCardIntent(
          candidate.id,
          candidate.card_intent_attempts,
          MAX_JOB_ATTEMPTS,
          now,
          CARD_INTENT_RETRY_DELAY_MS,
          candidate.revision,
        );

        if (!claimed) return;
        claimedAttempt = candidate.card_intent_attempts + 1;

        const proposal = yield* readRosterProposal(candidate.id);
        const raid = proposal === null ? null : yield* readRaid(proposal.raid_id);

        if (proposal === null || raid === null) {
          yield* setRosterProposalCardIntentState(candidate.id, "skipped", now, undefined, candidate.revision);

          return;
        }

        const actorId = candidate.card_actor_id ?? candidate.created_by;
        const card = yield* rosterProposalCard(proposal, raid, actorId, now, secret, candidate.revision);

        if (card === null || !(yield* isRosterProposalCardCurrent(candidate.id, candidate.revision, now))) {
          yield* setRosterProposalCardIntentState(candidate.id, "skipped", now, undefined, candidate.revision);

          return;
        }

        attemptedJobIds.add(jobId);
        yield* ensureRosterProposalCardQueued(env.JOBS, candidate.id, jobId, candidate.card_channel_id, card.payload, now);
      }).pipe(
        Effect.catch(error => {
          if (error.cause instanceof LeaseLost) return Effect.fail(error);

          if (claimedAttempt !== null && claimedAttempt >= MAX_JOB_ATTEMPTS) {
            return recoverEffectVoid("raid_commands_recovery", "mark_proposal_card_failed", setRosterProposalCardIntentState(candidate.id, "failed", now, claimedAttempt, candidate.revision));
          }

          return Effect.void;
        }),
      );
    }

    return attemptedJobIds;
  });
}

export function runRaidCommandMaintenance(env: RaidCommandMaintenanceEnv, now = new Date().toISOString()): Effect.Effect<void, D1Failed, RaidCommandMaintenanceStores> {
  return Effect.gen(function* () {
    const attemptedJobIds = yield* recoverRosterProposalCards(env, now);
    const jobs = yield* JobsStore;
    const recoverable = yield* jobs.listRecoverable(SYSTEM_ACTOR, { now, kinds: [...RAID_POST_JOB_KINDS] });
    const queue = env.JOBS;

    for (const job of recoverable) {
      if (attemptedJobIds.has(job.id)) continue;

      yield* Effect.gen(function* () {
        if (job.kind === "raid_command_post" && job.id.startsWith(ROSTER_PROPOSAL_CARD_JOB_PREFIX) && !(yield* rosterProposalDeliveryCurrent(job.id, now))
          && !(yield* hasPostOnceAttempt(job.job_key))) {
          const claimed = yield* jobs.claim(SYSTEM_ACTOR, { id: job.id, now });

          if (claimed !== null) yield* jobs.complete(SYSTEM_ACTOR, { id: claimed.id, attempt: claimed.lease, now });

          return;
        }

        yield* tryD1("raid-commands.requeueJob", () => queue.send({ id: job.id }));
        yield* jobs.markEnqueued(SYSTEM_ACTOR, { id: job.id, now });
      }).pipe(program => recoverEffectVoid("raid_commands_recovery", "requeue_job", program));
    }
  });
}

function rosterGroups(proposal: RaidRosterProposal) {
  const groups: Record<RaidRole | "reserve", string[]> = { tank: [], healer: [], melee: [], ranged: [], reserve: [] };

  for (const member of proposal.members) {
    const group = member.seat_kind === "reserve" ? "reserve" : member.role;

    const name = postName(member.display_name, member.character_name);

    groups[group].push(member.raid_group ? `${name} · Group ${member.raid_group}` : name);
  }

  return ([...SEAT_ROLES, "reserve"] as const)
    .map(role => ({ heading: role === "reserve" ? "Reserve" : roleLabel(role), rows: bullets(groups[role]) }));
}

export function proposalLines(proposal: RaidRosterProposal): string {
  return rosterGroups(proposal).map(({ heading, rows }) => section(heading, rows.length === 0 ? ["None"] : rows)).join("\n\n");
}

interface OfficialRosterEnv {
  readonly FORM_SECRET?: string | undefined;
  readonly DISCORD_BOT_TOKEN: string;
  readonly JOBS?: { send(input: { readonly id: string }): Promise<void> } | undefined;
  readonly EVENT_OBJECT?: EventNamespace | undefined;
  readonly DISCORD_RAID_SIGNUPS_CHANNEL_ID?: string | undefined;
}

type OfficialRosterResult = "scheduled" | "card" | "optional" | "queued" | "held" | "unconfigured" | "failed";

export function publishConfirmedRoster(env: OfficialRosterEnv, raid: RaidCommandRecord, roster: RaidRosterProposal, now: string): Effect.Effect<OfficialRosterResult, never, EventRaidStore | JobsStore | RaidStore> {
  return Effect.gen(function* (): Effect.fn.Return<OfficialRosterResult, D1Failed, EventRaidStore | JobsStore | RaidStore> {
    const eventId = yield* raidEventId(raid.id);
    const held = yield* raidIsHeld(raid.id);
    const early = !raid.is_optional && Date.parse(now) < rosterPostTime(raid.starts_at);

    if (eventId !== null) {
      const objects = env.EVENT_OBJECT;

      if (objects === undefined) return "failed";
      const stub = objects.getByName(eventId);
      yield* tryD1("raid-commands.wakeEvent", () => stub.wake());

      if (raid.is_optional) return "optional";

      return held && early ? "scheduled" : "card";
    }

    if (held || raid.is_optional) return "held";

    if (early) return "scheduled";
    const channelId = env.DISCORD_RAID_SIGNUPS_CHANNEL_ID;
    const queue = env.JOBS;
    const secret = env.FORM_SECRET;

    if (channelId === undefined || channelId === "" || queue === undefined || !secret) return "unconfigured";

    const customId = yield* tryD1("raid-commands.signAwayId", () => signCommandId("nudge", "away", String(raid.id), secret));

    yield* queueChannelMessage({ JOBS: queue, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN }, { jobId: `${RAID_COMMAND_JOB_PREFIX}:roster-confirmed:${raid.id}`, channelId }, {
      content: "@here",
      embeds: [{ title: `Roster · ${raidLabel(raid)}`, description: proposalLines(roster) }],
      components: [{ type: 1, components: [{ type: 2, style: 2, label: "Away for this raid", custom_id: customId }] }],
      allowed_mentions: { parse: ["everyone"] },
    }, now);

    return "queued";
  }).pipe(Effect.catch(() => Effect.succeed("failed" as const)));
}

export function publishDueLegacyRosters(env: OfficialRosterEnv, now: string): Effect.Effect<void, D1Failed, RaidRosterStores> {
  return Effect.gen(function* () {
    const due = yield* withRaidCommand(store => store.listDueLegacyRosterIds(now));

    for (const id of due) {
      const raid = yield* readRaid(id);
      const roster = yield* readConfirmedRoster(id);

      if (raid && roster) yield* publishConfirmedRoster(env, raid, roster, now);
    }
  });
}

export const OFFICIAL_CARD_NOTE: Readonly<Record<OfficialRosterResult, string>> = {
  scheduled: "The roster is scheduled for #official-raids 48 hours before the raid.",
  card: "The #official-raids card is updating.",
  optional: "The optional raid keeps its signup card.",
  queued: "It is posting in #official-raids.",
  held: "It stays private until the raid card posts.",
  unconfigured: "#official-raids isn't set up, so nothing was posted.",
  failed: "The card didn't update. The roster is saved. Check the card again in a few minutes.",
};

function signupText(outcome: SignupOutcome, count: number): string {
  if (outcome === "signed") return `Signed up for ${count} raid${count === 1 ? "" : "s"}.`;

  if (outcome === "withdrawn") return `Marked away for ${count} raid${count === 1 ? "" : "s"}.`;

  if (outcome === "not_authorized" || outcome === "not_eligible") return "Only Raiders, Trials, Reserves, Officers, and the GM can sign up.";

  if (outcome === "no_character") return "Add an active character first, or pick one of yours.";

  if (outcome === "role_mismatch") return "That role doesn't match that character.";

  if (outcome === "cancelled") return "This raid is cancelled.";

  if (outcome === "closed") return "Sign-ups closed for that raid. Ping the Raid Lead in #raid.";

  if (outcome === "past") return "That raid already started or ended.";

  return "That raid isn't available.";
}

export function responseForSignup(outcome: SignupOutcome, count: number): Response {
  return commandReply(signupText(outcome, count));
}

export function signupAdd(input: CommandInput, ctx: SignupServicesContext, source: "command" | "reminder" = "command"): Effect.Effect<Response, D1Failed, RaidSignupActionStores> {
  const selector = stringOption(input, "raid");
  const characterReference = stringOption(input, "character");

  return Effect.gen(function* () {
    const raids = yield* resolveCommandRaids(selector, ctx.now, GUILD_TIME_ZONE, "");

    if (raids.length === 0) return commandReply(selector === undefined ? "No raids scheduled yet." : "Couldn't find that raid.");

    const defaultCharacter = characterReference === undefined
      ? yield* mainCharacter(input.actorId)
      : yield* ownCharacter(input.actorId, characterReference);

    let firstFailure: RaidSignupDecision | null = null;
    const confirmed: { readonly raid: string; readonly character: string }[] = [];
    const waiting: { readonly raid: string; readonly character: string }[] = [];

    for (const raid of raids) {
      const assigned = source === "reminder" && characterReference === undefined
        ? yield* assignedCharacter(raid.id, input.actorId)
        : null;

      const character = assigned ?? defaultCharacter;

      if (character === null) return commandReply(characterReference === undefined ? "Add your character first: `/me character set`." : "Pick one of your own characters.");
      const role = parseRaidRole(character.role);

      if (role === null) return commandReply("That character has no raid role yet. Set one with `/me character set`.");

      const decision = yield* applyRaidSignup(ctx.env, ctx.transport, input.actorId, raid, { id: character.id, role }, ctx.now, { kind: "interaction", interaction: { id: input.id, source } });

      if (decision.kind === "outcome" && decision.outcome === "signed") {
        const entry = { raid: raidLabel(raid), character: `${character.first_name} ${character.last_name}` };

        if (decision.placement === "waiting") waiting.push(entry);
        else confirmed.push(entry);
      } else {
        firstFailure ??= decision;
      }
    }

    if (firstFailure !== null && confirmed.length === 0 && waiting.length === 0) {
      return firstFailure.kind === "outcome" ? responseForSignup(firstFailure.outcome, 0) : commandReply(firstFailure.error);
    }

    const parts: string[] = [];

    if (confirmed.length > 0) {
      const charName = confirmed[0]?.character ?? "";

      parts.push(`You're confirmed for ${confirmed.map(item => item.raid).join(" and ")} with ${charName}.`);
    }

    if (waiting.length > 0) {
      const charName = waiting[0]?.character ?? "";

      parts.push(`You're on the waiting list for ${waiting.map(item => item.raid).join(" and ")} with ${charName}.`);
    }

    return commandReply(parts.join(" "));
  });
}

export function logLateWithdrawal(raid: RaidCommandRecord, memberId: string, requestId: string, now: string): Effect.Effect<void, D1Failed, BotLogStore> {
  if (Date.parse(raid.starts_at) - Date.parse(now) >= 48 * 3_600_000) return Effect.void;

  return Effect.gen(function* () {
    const label = yield* memberLabel(memberId);

    yield* logBotEvent(`withdraw:${raid.id}:${memberId}:${requestId}`, `${label} withdrew from ${guildDay(raid.starts_at)} raid (late)`, now);
  });
}

export function signupWithdraw(input: CommandInput, ctx: SignupServicesContext, source: RaidSignupActionSource = "command"): Effect.Effect<Response, D1Failed, RaidSignupActionStores> {
  const selector = stringOption(input, "raid");

  return Effect.gen(function* () {
    const selected = yield* resolveWithdrawalRaids(selector, ctx.now);

    if (selected.kind === "missing") return commandReply(selector === undefined ? "No raids scheduled yet." : "Couldn't find that raid.");

    if (selected.kind === "ambiguous") {
      const choices = formatAmbiguousRaidChoices(selected.raids, raid => raidLabel(raid));

      return commandReply(`More than one raid matches. Choose a raid ID. Your signups are unchanged.\n${choices}`);
    }

    const raids = selected.raids;
    const roster = yield* RosterStore;
    const saved: string[] = [];
    const failures: string[] = [];

    for (const raid of raids) {
      const beforeState = yield* roster.readSignupState(raid.id, input.actorId);

      const decision = yield* applyRaidWithdrawal(
        ctx.env,
        ctx.transport,
        input.actorId,
        raid,
        ctx.now,
        source === "command" ? "command" : "reminder",
        { kind: "interaction", interaction: { id: input.id, source } },
      );

      if (decision.kind === "outcome" && decision.outcome === "withdrawn") {
        saved.push(raidLabel(raid));

        if (!decision.replayed && beforeState !== "out") yield* logLateWithdrawal(raid, input.actorId, input.id, ctx.now);
      } else {
        const reason = decision.kind !== "outcome" ? decision.error
          : decision.outcome === "no_character" ? "There is no active signup to withdraw."
          : signupText(decision.outcome, 0);

        failures.push(raids.length === 1 ? reason : `${raidLabel(raid)}: ${reason}`);
      }
    }

    if (failures.length > 0) {
      if (saved.length > 0) failures.unshift(`Marked away for ${saved.join(" and ")}.`);

      return commandReply(failures.join("\n"));
    }

    if (source === "away" && saved.length === 1) return commandReply("You're marked away for this raid. Your other raids are unchanged.");

    return responseForSignup("withdrawn", saved.length);
  });
}

export function rosterReplyText(sections: readonly { title: string; roster: RaidRosterProposal | null; note: string }[]): string {
  const empty = "No roster is confirmed yet.\nOfficers confirm it, then it goes up in #official-raids.";
  const full = sections.map(({ title, roster, note }) => `${title}\n${roster === null ? empty : proposalLines(roster)}${note}`);
  const first = sections[0];

  if (!first?.roster || fitCount(full, 2_000, "\n\n", "raid") > 0) return fitRows(full, 2_000, "\n\n", "raid");

  const members = rosterGroups(first.roster).flatMap(({ heading, rows }) =>
    rows.map((row, index) => index === 0 ? section(heading, [row]) : row));

  const remaining = full.length - 1;
  const tail = remaining === 0 ? "" : `\n\n+${remaining} more raid${remaining === 1 ? "" : "s"}`;
  const room = 2_000 - first.title.length - first.note.length - tail.length - 1;

  return `${first.title}\n${fitRows(members, room, "\n", "member")}${first.note}${tail}`;
}

function rosterShow(input: CommandInput, ctx: RaidCommandServicesContext): Effect.Effect<Response, D1Failed, RaidRosterStores> {
  const selector = stringOption(input, "raid");

  return Effect.gen(function* () {
    const raids = yield* resolveCommandRaids(selector, ctx.now, GUILD_TIME_ZONE, input.actorId);

    if (raids.length === 0) return commandReply("Couldn't find that raid.");
    const sections = [];
    let officer: boolean | undefined;

    for (const raid of raids) {
      if (yield* raidIsHeld(raid.id)) return commandReply("That raid is still held. Its roster stays private until its card posts.");

      if ((yield* readRoster({ member_id: input.actorId }, raid.id, guildLocalDateOrPrefix(raid.starts_at))) === null) return commandReply("Only Raiders, Trials, Reserves, Officers, and the GM can see the roster.");

      if (officer === undefined) officer = yield* isServingOfficer(input.actorId);
      const roster = yield* readConfirmedRoster(raid.id);

      const note = officer && roster !== null ? `\n\n${OFFICIAL_CARD_NOTE[yield* publishConfirmedRoster(ctx.env, raid, roster, ctx.now)]}` : "";

      sections.push({ title: `### ${raidLabel(raid)}`, roster, note });
    }

    const roster = sections.length === 1 && sections[0]?.roster;

    if (officer && roster) {
      const confirmId = yield* withRaidCommand(store => store.readLatestConfirmedActionId(roster.id));

      if (confirmId !== null) {
        const components = yield* tryD1("raid-commands.reportButtons", () => reportButtons(confirmId, ctx.env.FORM_SECRET, true));

        return commandReply(rosterReplyText(sections), [{ type: 1, components }]);
      }
    }

    return commandReply(rosterReplyText(sections));
  });
}

function raidInfo(raid: RaidCommandRecord) {
  return { title: raidLabel(raid), day: guildLocalDateOrPrefix(raid.starts_at), size: raid.size, optional: Boolean(raid.is_optional) };
}

function rosterRevision(proposalId: string): Effect.Effect<number, D1Failed, RaidCommandStore> {
  return withRaidCommand(store => store.readRosterRevision(proposalId));
}

export function rosterProposalCard(
  proposal: RaidRosterProposal,
  raid: RaidCommandRecord,
  officer: string,
  now: string,
  secret: string,
  expectedRevision: number,
): Effect.Effect<{ readonly key: string; readonly lines: string; readonly payload: DiscordMessagePayload } | null, D1Failed, RaidCommandStore | RaidStore | RosterCardStore> {
  return Effect.gen(function* () {
    const revision = yield* rosterRevision(proposal.id);

    if (revision !== expectedRevision) return null;
    const current = yield* readRosterProposal(proposal.id);

    if (current?.status !== "draft") return null;
    const mainRoles = new Set(current.members.filter(member => member.seat_kind === "main").map(member => member.role));
    const canSwap = current.members.some(member => member.seat_kind === "reserve" && mainRoles.has(member.role));
    const key = `roster-proposal:${rosterProposalCardSuffix(proposal.id, revision)}`;
    const version = yield* tryD1("raid-commands.contentVersion", () => contentVersion(key));
    const buttons: DiscordButtonComponent[] = [];

    for (const action of ["swap", "confirm"] as const) {
      const id = action + version;
      const result = yield* createProposalAction({ member_id: officer }, { id, proposalId: proposal.id, actorId: officer, action, payload: "", now, expiresAt: proposal.expires_at });

      if (result !== "created" && result !== "existing") return null;
      const customId = yield* tryD1("raid-commands.signProposalAction", () => signCommandId(RAID_SCOPE, action, id, secret));
      buttons.push({ type: 2, style: action === "swap" ? 2 : 3, label: action === "swap" ? "Swap" : "Confirm", disabled: action === "swap" && !canSwap, custom_id: customId });
    }

    const source = current.named ? "Officer list" : "Signups and crew defaults";
    const lines = `${source}\n\n${proposalLines(current)}`;

    buttons.push(...(yield* tryD1("raid-commands.reportButtons", () => reportButtons("confirm" + version, secret, false))));
    const footer = `Any officer can ${canSwap ? "swap seats or " : ""}confirm this proposal. It expires <t:${Math.floor(Date.parse(current.expires_at) / 1000)}:R>.`;

    const payload: DiscordMessagePayload = {
      embeds: [yield* proposalEmbed(current, raidInfo(raid), source, footer)],
      components: [{ type: 1, components: buttons }],
      allowed_mentions: { parse: [] },
    };

    return { key, lines, payload };
  });
}

function oneRaid(selector: string, now: string, viewer: string, multiple: string) {
  return Effect.map(resolveCommandRaids(selector, now, GUILD_TIME_ZONE, viewer), raids =>
    raids.length > 1 ? { error: multiple } : raids[0] ?? { error: "Couldn't find that raid." });
}

function rosterBuild(input: CommandInput, ctx: RaidCommandServicesContext): Effect.Effect<Response, D1Failed, RaidCommandAllStores> {
  const selector = stringOption(input, "raid");

  if (selector === undefined) return Effect.succeed(commandReply("Pick a raid."));
  const channelId = rosterChannel(ctx.env);

  if (channelId === null) return Effect.succeed(commandReply("The officers channel isn't set up."));

  return Effect.gen(function* () {
    const raid = yield* oneRaid(selector, ctx.now, input.actorId, "Pick one raid to build.");

    if ("error" in raid) return commandReply(raid.error);
    const proposalId = `rp${raid.id}${input.id.slice(-12)}`;

    const proposalResult = yield* buildRosterProposal({ member_id: input.actorId }, {
      proposalId,
      raidId: raid.id,
      localDate: guildLocalDateOrPrefix(raid.starts_at),
      now: ctx.now,
      expiresAt: addMinutes(ctx.now, ROSTER_PROPOSAL_MINUTES),
    });

    if (proposalResult.kind === "not_authorized") return commandReply("Only current officers and the GM can build a roster.");

    if (proposalResult.kind === "missing") return commandReply("Couldn't find that raid.");

    if (proposalResult.kind === "cancelled") return commandReply("This raid is cancelled.");

    if (proposalResult.kind === "past") return commandReply("That raid already started or ended.");

    if (proposalResult.kind === "invalid") return commandReply("Couldn't save the roster proposal.");
    const proposal = proposalResult.proposal;
    const card = yield* rosterProposalCard(proposal, raid, input.actorId, ctx.now, ctx.env.FORM_SECRET, 0);

    if (!card) return commandReply("The roster changed. Ask me for the current proposal.");

    return yield* postPublicOnce(ctx, channelId, card.key, card.payload).pipe(
      Effect.as(commandReply("Roster proposal is up in #chief-of-staff. Nothing goes public until an officer presses Confirm.")),
      Effect.catch(() => Effect.succeed(commandReply("Proposal saved, but Discord rejected the #chief-of-staff post. Try again."))),
    );
  });
}

function raidNext(ctx: RaidCommandServicesContext): Effect.Effect<Response, D1Failed, RaidStore> {
  return Effect.gen(function* () {
    const raids = yield* resolveCommandRaids(undefined, ctx.now, GUILD_TIME_ZONE, "");
    const raid = raids[0];

    return raid === undefined ? commandReply("No raids scheduled yet.") : commandReply(yield* trySync("raid-commands.describeRaid", () => describeRaid(raid)));
  });
}

export function cancelRaidCard(env: RaidSignupServicesEnv, transport: DiscordFetch, raidId: number, memberId: string, now: string): Effect.Effect<string | null, D1Failed, EventAccessStore | EventRaidStore> {
  return Effect.gen(function* () {
    const eventId = yield* raidEventId(raidId);

    if (eventId === null) return null;

    return yield* cancelLinkedEvent(env, transport, eventId, memberId, now);
  });
}

function cancelLinkedEvent<R>(env: RaidSignupServicesEnv, transport: DiscordFetch<R>, eventId: string, memberId: string, now: string, checkedVersion?: number): Effect.Effect<string | null, D1Failed, EventAccessStore | R> {
  const secret = env.FORM_SECRET;

  if (secret === undefined || secret === "") return Effect.succeed("Events are not available here.");

  return Effect.map(cancelRaidEvent({ ...env, FORM_SECRET: secret }, transport, eventId, memberId, now, checkedVersion), change => "error" in change ? change.error : null);
}

const EVENT_CANCEL_REASON = "Cancelled in the events app.";

export function cancelRaidEverywhere<R>(env: RaidSignupServicesEnv, transport: DiscordFetch<R>, raidId: number, memberId: string, reason: string, now: string): Effect.Effect<{ readonly outcome: CancelRaidOutcome } | { readonly error: string }, D1Failed, RaidCancelStores | R> {
  return Effect.gen(function* () {
    const eventId = yield* raidEventId(raidId);
    const objects = env.EVENT_OBJECT;
    const event = eventId === null || objects === undefined ? null : yield* tryD1("raid-commands.readEvent", () => objects.getByName(eventId).read());

    if (eventId !== null && event?.status !== "cancelled") {
      if (event === null) return { error: env.EVENT_OBJECT === undefined ? "Events are not available yet." : "Event not found." };

      if (Date.parse(event.startsAt) <= Date.parse(now)) return { outcome: "past" };

      const cardError = yield* cancelLinkedEvent(env, transport, eventId, memberId, now, event.version);

      if (cardError !== null) return { error: cardError };
    }

    const outcome = yield* cancelRaid({ member_id: memberId }, { raidId, reason, now });

    if (outcome !== "already_cancelled" || eventId === null) return { outcome };

    const kept = yield* withRaidCommand(store => store.recordEventCancelReason(raidId, reason.trim(), memberId, EVENT_CANCEL_REASON, now));

    return { outcome: kept ? "cancelled" : outcome };
  });
}

function raidCancel(input: CommandInput, ctx: RaidCommandServicesContext): Effect.Effect<Response, D1Failed, RaidCommandAllStores> {
  const selector = stringOption(input, "raid");
  const reason = stringOption(input, "reason");

  if (selector === undefined || reason === undefined) return Effect.succeed(commandReply("Pick a raid and give a reason."));

  return Effect.gen(function* () {
    const raid = yield* oneRaid(selector, ctx.now, input.actorId, "Pick one raid to cancel.");

    if ("error" in raid) return commandReply(raid.error);
    const held = yield* raidIsHeld(raid.id);
    const result = yield* cancelRaidEverywhere(ctx.env, ctx.transport, raid.id, input.actorId, reason, ctx.now);

    if ("error" in result) return commandReply(`The raid is not cancelled: ${result.error}`);
    const { outcome } = result;

    if (outcome === "not_authorized") return commandReply("Only an Officer or GM can cancel a raid.");

    if (outcome === "already_cancelled") return commandReply("That raid is already cancelled.");

    if (outcome === "past") return commandReply("You can't cancel a raid that already started.");

    if (outcome !== "cancelled") return commandReply("That raid can't be cancelled.");

    if (held) return commandReply(`Cancelled held raid ${raidLabel(raid)}. Nothing was posted in #raid.`);

    return yield* postPublicOnce(ctx, ctx.env.DISCORD_RAID_CHANNEL_ID, `raid-cancel:${raid.id}`, {
      embeds: [{ title: `Raid cancelled · ${raidLabel(raid)}`, description: `Reason: ${reason.trim()}` }],
      allowed_mentions: { parse: [] },
    }).pipe(
      Effect.as(commandReply(`Cancelled ${raidLabel(raid)}.`)),
      Effect.catch(() => Effect.succeed(commandReply("Raid cancelled. I couldn't confirm the public notice. Check #raid before you post it."))),
    );
  });
}

function raidAttendance(input: CommandInput, ctx: RaidCommandServicesContext): Effect.Effect<Response, D1Failed, RaidStore> {
  const selector = stringOption(input, "raid");
  const status = parseAttendanceStatus(stringOption(input, "status"));
  const minutes = integerOption(input, "minutes") ?? null;
  const member = stringOption(input, "member");

  if (status === null || member === undefined) return Effect.succeed(commandReply("Pick a member and a valid attendance status."));

  return Effect.gen(function* () {
    const selected = yield* resolveRaidWrite(selector, ctx.now, input.actorId);

    if (selected.kind !== "selected") return commandReply(raidWriteSelectionMessage(selected));

    const outcome = yield* recordAttendance({ member_id: input.actorId }, {
      raidId: selected.raid.id,
      memberId: member,
      status,
      minutes,
      now: ctx.now,
    });

    if (outcome === "not_authorized") return commandReply("Only the Raid Lead or GM can record attendance.");

    if (outcome === "missing_raid") return commandReply("Couldn't find that raid.");

    if (outcome === "cancelled") return commandReply("This raid is cancelled.");

    if (outcome === "future") return commandReply("You can record attendance once the raid starts.");

    if (outcome === "invalid_minutes") return commandReply("For late or left early, use 1 to 119 minutes. Present is 120.");

    if (outcome === "invalid_target") return commandReply("That member isn't active and signed up for this raid.");
    const rows = yield* readAttendance({ member_id: input.actorId }, selected.raid.id);
    const list = rows === null || rows.length === 0 ? "No attendance recorded yet." : fitRows(bullets(rows.map(row => `${postName(row.display_name, row.character_name)} · ${sentenceLabel(row.status)}${row.minutes === null ? "" : ` · ${minutesLabel(row.minutes)}`}`)), 1_900);

    return commandReply(`Attendance saved.\n\n${list}`);
  });
}

export function handleRaidCommand(input: CommandInput, ctx: RaidCommandServicesContext): Effect.Effect<Response | null, D1Failed, RaidCommandAllStores> {
  if (input.name === "signup") {
    if (input.path[1] === "add") return signupAdd(input, ctx, "command");

    if (input.path[1] === "withdraw") return signupWithdraw(input, ctx, "command");

    return Effect.succeed(commandReply("Pick signup add or withdraw."));
  }

  if (input.name === "roster") {
    if (input.path[1] === "show") return rosterShow(input, ctx);

    if (input.path[1] === "build") return rosterBuild(input, ctx);

    return Effect.succeed(commandReply("Pick roster show or build."));
  }

  if (input.name !== "raid") return Effect.succeed(null);

  if (input.path[1] === "next") return raidNext(ctx);

  if (input.path[1] === "cancel") return raidCancel(input, ctx);

  if (input.path[1] === "check") return Effect.map(raidCheckReport(input.actorId, stringOption(input, "raid"), ctx.now), commandReply);

  if (input.path[1] === "attendance") return raidAttendance(input, ctx);

  return Effect.succeed(commandReply("Pick raid next, cancel, check, or attendance."));
}

function modalResponse(customId: string): Response {
  return Response.json({ type: 9, data: {
    custom_id: customId,
    title: "Swap roster seats",
    components: [
      { type: 1, components: [{ type: 4, custom_id: "main", label: "Main seat", style: 1, required: true, max_length: 100 }] },
      { type: 1, components: [{ type: 4, custom_id: "reserve", label: "Reserve seat", style: 1, required: true, max_length: 100 }] },
    ],
  } });
}

type RaidComponentAction = "swap" | "confirm" | "ready" | "buffs" | "sync" | "ask";

function isRaidComponentAction(action: string): action is RaidComponentAction {
  return action === "swap" || action === "confirm" || action === "ready" || action === "buffs" || action === "sync" || action === "ask";
}

function runVerifiedRaidComponent(input: CommandComponentInput, ctx: RosterControlServicesContext, view: RaidComponentAction, reference: string): Effect.Effect<Response, D1Failed, RaidCommandAllStores> {
  return Effect.gen(function* () {
    const action = yield* proposalAction(reference);

    if (action === null || action.action !== (view === "swap" ? "swap" : "confirm")) return commandReply("This card is out of date. Use the latest roster in #chief-of-staff.");

    if (!(yield* isServingOfficer(input.actorId))) return commandReply("Only current officers and the GM can change the roster.");

    const draft = yield* readRosterProposal(action.proposalId);

    if (view === "ask" && input.type === 3) return questionModal(input.customId);

    if (view === "ready" || view === "buffs" || view === "sync" || view === "ask") {
      if (!draft || draft.status === "superseded" || (draft.status === "draft" && (action.consumed || Date.parse(draft.expires_at) <= Date.parse(ctx.now)))
        || (draft.status === "confirmed" && (yield* readConfirmedProposalId(draft.raid_id)) !== draft.id)) {
        return commandReply("This card is out of date. Use the latest roster in #chief-of-staff.");
      }

      const selected = yield* readRaid(draft.raid_id);

      if (selected?.status !== "planned") return commandReply("This raid is no longer planned.");

      if (view === "ask") return yield* askAboutRoster(ctx, input, draft, raidInfo(selected), selected, reference);

      return yield* privateReport(draft, raidInfo(selected), input.actorId, view, reference, ctx.env.FORM_SECRET);
    }

    if (draft?.status === "confirmed") return commandReply("An officer already confirmed the roster for this raid. Nothing changed.");

    if (action.consumed || draft?.status !== "draft") return commandReply("This card is out of date. Use the latest roster in #chief-of-staff.");

    if (Date.parse(ctx.now) >= Date.parse(draft.expires_at)) return commandReply("This proposal expired. Ask me for a new draft.");

    if (view === "swap") {
      const main = input.values.get("main") ?? input.selectedValues[0];
      const reserve = input.values.get("reserve") ?? input.selectedValues[1];

      if (main === undefined || reserve === undefined) return modalResponse(input.customId);

      const channel = rosterChannel(ctx.env);

      const swapInput = {
        proposalId: action.proposalId,
        actionId: reference,
        mainMember: main,
        reserveMember: reserve,
        now: ctx.now,
      };

      const nextRevision = (yield* rosterRevision(action.proposalId)) + 1;

      const outcome = yield* swapRosterProposal(
        { member_id: input.actorId },
        channel === null ? swapInput : { ...swapInput, cardChannelId: channel },
      );

      if (outcome === "updated") {
        const proposal = yield* readRosterProposal(action.proposalId);
        const raid = proposal && (yield* resolveCommandRaids(String(proposal.raid_id), ctx.now, GUILD_TIME_ZONE, input.actorId))[0];
        const card = proposal && raid && (yield* rosterProposalCard(proposal, raid, input.actorId, ctx.now, ctx.env.FORM_SECRET, nextRevision));

        if (!channel || !card) return commandReply("Seats swapped. Ask me to show the updated roster before you confirm.");
        yield* postPublicOnce(ctx, channel, card.key, card.payload);

        return commandReply("Seats swapped. Review the new card in #chief-of-staff. The old buttons are off.");
      }

      if (outcome === "invalid_selection") return commandReply("Pick one main seat and one reserve with the same role.");

      if (outcome === "already_done") return commandReply("That swap button was already used.");

      return commandReply("The roster changed or expired. Ask me to draft it again.");
    }

    const outcome = yield* confirmRosterProposal({ member_id: input.actorId }, {
      proposalId: action.proposalId,
      actionId: reference,
      now: ctx.now,
    });

    if (outcome === "not_authorized") return commandReply("Only current officers and the GM can confirm the roster.");

    if (outcome === "already_done") {
      const current = yield* readRosterProposal(action.proposalId);

      return commandReply(current?.status === "confirmed" ? "An officer already confirmed the roster for this raid. Nothing changed." : "This roster is no longer current. Check the latest roster in #chief-of-staff.");
    }

    if (outcome !== "updated") return commandReply("The roster or groups changed, or this proposal expired. Ask me to draft a fresh proposal.");
    const proposalRaidId = yield* withRaidCommand(store => store.readProposalRaidId(action.proposalId));
    const raid = proposalRaidId === null ? undefined : (yield* resolveCommandRaids(String(proposalRaidId), ctx.now, GUILD_TIME_ZONE, input.actorId))[0];
    const roster = raid === undefined ? null : yield* readRosterProposal(action.proposalId);

    if (raid === undefined || roster === null) return commandReply("Roster confirmed. No public post was made.");

    if (input.messageId && input.channelId && input.channelId === rosterChannel(ctx.env)) {
      const path = `/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}`;
      const embed = yield* recoverEffectWith("raid_commands_recovery", "proposal_embed", () => null, proposalEmbed(roster, raidInfo(raid), "", ""));

      const updateCard = Effect.gen(function* () {
        if (embed === null) return yield* Effect.fail(new Error("Could not build confirmed roster embed."));
        const components = yield* Effect.tryPromise({ try: () => reportButtons(reference, ctx.env.FORM_SECRET, true), catch: toError });

        const payload: DiscordMessagePayload = {
          embeds: [embed],
          components: [{ type: 1, components }],
          allowed_mentions: { parse: [] },
        };

        yield* discordRequest(ctx.env, path, "PATCH", IgnoredArguments, payload, ctx.transport);
      });

      yield* deferWork(ctx.context, updateCard.pipe(
        discordFailed("raid-commands.updateConfirmedCard"),
        Effect.catch(() => Effect.sync(() => { console.warn("Could not update the confirmed roster card."); })),
      ));
    }

    return commandReply(`Roster confirmed. ${OFFICIAL_CARD_NOTE[yield* publishConfirmedRoster(ctx.env, raid, roster, ctx.now)]}`);
  });
}

export async function prepareRaidCommandComponent(input: CommandComponentInput, ctx: RosterControlServicesContext): Promise<Effect.Effect<Response | null, D1Failed, RaidCommandAllStores>> {
  if (!input.customId.startsWith("tiger-team:command:raid:")) return Effect.succeed(null);
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  if (verified === null || verified.scope !== RAID_SCOPE || !isRaidComponentAction(verified.action)) return Effect.succeed(commandReply("That button isn't valid."));

  return runVerifiedRaidComponent(input, ctx, verified.action, verified.reference);
}
