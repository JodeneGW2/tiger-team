import { Base64Url } from "effect/encoding";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { looseStruct, positiveInt } from "@tiger/core/schema";
import { ApplicationStore } from "./stores/application-store.ts";
import { D1Failed, failD1 as failCause, deferWork, tryD1, type WaitUntilContext } from "./stores/d1.ts";
import { recoverCauseVoid, recoverEffectVoid } from "./background-failures.ts";
import { JobsStore, type Actor } from "./stores/jobs-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { ROLE_DELIVERY_ATTEMPT_LIMIT, TRIAL_SCORE_POST_JOB_KIND, TrialStore, trialDecisionNoticeFence, trialScorePostJobId } from "./stores/trial-store.ts";
import { DiscordHttpError, officersChannel, postOnce, PostOnceError, type DiscordMessagePayload, type DiscordFetch } from "@tiger/core/discord";
import {
  checkRoleDelivery,
  createTrialDecisionAction,
  createTrialScoreAction,
  decideTrial,
  getPendingDecisionDelivery,
  getTrialDecisionAction,
  getTrialReview,
  getTrialScoreAction,
  listPendingDecisionDeliveries,
  listPendingRoleDeliveries,
  markDecisionNoticeDelivered,
  markDecisionOutcomeQueued,
  markRoleDelivered,
  openTrialReview,
  readDecisionNoticeRef,
  recordDecisionNoticeAlert,
  recordDecisionNoticeFailure,
  recordRoleDeliveryAlert,
  recordRoleDeliveryFailure,
  saveDecisionNoticeRef,
  saveTrialScore,
  setTrialThread,
  stopRoleDelivery,
} from "./domain/review-commands.ts";
import type {
  DecideTrialOutcome,
  DecisionDeliveryRecord,
  ReviewDecision,
  RoleDeliveryRecord,
  TrialReviewRecord,
  TrialStaff,
} from "./stores/trial-store.ts";
import { botEventText } from "./stores/bot-log-store.ts";
import type { CommandComponentInput, CommandContext, CommandInput } from "./command-context.ts";
import { parseCommandId, commandReply as response, signCommandId, stringOption, verifyCommandId } from "./command-context.ts";
import { sentenceLabel } from "./labels.ts";
import { queueDirectMessage } from "./raid-post-queue.ts";
import { discordMessages, discordMessageSchema, discordRequest, jobLedger, postOnceLedger, recoveryMessageSchema, sendDiscordRequest } from "./discord-rest.ts";
import { discordFailed } from "./discord-calls.ts";

const SYSTEM_ACTOR = { member_id: "review-automation" } as const;

const REVIEW_SCOPE = "review";

const REVIEW_DECISIONS: readonly ["raider", "extend", "decline"] = ["raider", "extend", "decline"];

const MAX_RATIONALE_LENGTH = 2_000;

const EPHEMERAL_FLAG = 64;

const RETRY_TITLE = "Trial review not saved";

const SCORE_FIELDS = [
  ["preparation", "Preparation"],
  ["execution", "Execution"],
  ["communication", "Communication"],
  ["reliability", "Reliability"],
] as const;

export type ReviewCommandServices = ApplicationStore | JobsStore | PostOnceStore | RaidStore | TrialStore;

type ReviewCommandServicesContext = Omit<CommandContext, "env" | "context"> & {
  readonly env: ReviewCommandEnv;
  readonly context: WaitUntilContext;
};

type VerifiedReviewCommand = { readonly scope: string; readonly action: string; readonly reference: string };

const catchReviewError = <R>(program: Effect.Effect<Response, D1Failed, R>): Effect.Effect<Response, never, R> =>
  program.pipe(
    Effect.catch(() => Effect.succeed(response("Couldn't save the review. Try again."))),
    Effect.catchDefect(() => Effect.succeed(response("Couldn't save the review. Try again."))),
  );

export interface ReviewCommandEnv {
  readonly FORM_SECRET: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
  readonly DISCORD_TRIAL_ROLE_ID: string;
  readonly DISCORD_RAIDER_ROLE_ID?: string | undefined;
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
}

const threadMessageListSchema = Schema.Array(looseStruct({
  id: Schema.String.check(Schema.isMinLength(1)),
  components: Schema.optional(Schema.Array(looseStruct({
    components: Schema.optional(Schema.Array(looseStruct({ custom_id: Schema.optional(Schema.String) }))),
  }))),
}));

function actor(memberId: string): Actor {
  return { member_id: memberId };
}

function scoreValue(values: ReadonlyMap<string, string>, field: string): number | null {
  const value = values.get(field)?.trim();

  if (value === undefined || !/^\d+$/u.test(value)) return null;
  const score = Number(value);

  return Number.isSafeInteger(score) && score >= 1 && score <= 4 ? score : null;
}

function randomReference(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  return Base64Url.encode(bytes);
}

function scoreFields(values: ReadonlyMap<string, string>): {
  readonly preparation: number;
  readonly execution: number;
  readonly communication: number;
  readonly reliability: number;
  readonly rationale: string;
} | null {
  const preparation = scoreValue(values, "preparation");
  const execution = scoreValue(values, "execution");
  const communication = scoreValue(values, "communication");
  const reliability = scoreValue(values, "reliability");
  const rationale = values.get("rationale");

  if (preparation === null || execution === null || communication === null || reliability === null
    || rationale === undefined || rationale.trim().length === 0 || rationale.length > MAX_RATIONALE_LENGTH) return null;

  return { preparation, execution, communication, reliability, rationale };
}

function modalResponse(customId: string, values?: Readonly<Record<string, string>>): Response {
  const fields = [
    ...SCORE_FIELDS.map(([id, label]) => ({ id, label: label + " (1–4)", placeholder: "1, 2, 3, or 4", value: values?.[id] })),
    { id: "rationale", label: "Rationale", placeholder: "What did you see?", value: values?.rationale },
  ];

  return Response.json({
    type: 9,
    data: {
      custom_id: customId,
      title: "Trial review score",
      components: fields.map(field => ({
        type: 1,
        components: [{
          type: 4,
          custom_id: field.id,
          style: field.id === "rationale" ? 2 : 1,
          label: field.label,
          placeholder: field.placeholder,
          required: true,
          max_length: field.id === "rationale" ? MAX_RATIONALE_LENGTH : 1,
          value: field.value?.slice(0, field.id === "rationale" ? MAX_RATIONALE_LENGTH : 1) ?? "",
        }],
      })),
    },
  });
}

function retryResponse(
  content: string,
  values: Readonly<Record<string, string>>,
  customId: string,
): Response {
  const fields = SCORE_FIELDS.map(([key, name]) => ({ name, value: values[key] ?? "—" }));

  return Response.json({
    type: 4,
    data: {
      content,
      flags: EPHEMERAL_FLAG,
      embeds: [{ title: RETRY_TITLE, description: values.rationale ?? "", fields }],
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "Retry review", custom_id: customId }] }],
      allowed_mentions: { parse: [] },
    },
  });
}

function retryValues(input: CommandComponentInput, env: ReviewCommandEnv): Readonly<Record<string, string>> | null {
  const message = input.message;

  if (message === undefined || ((message.flags ?? 0) & EPHEMERAL_FLAG) !== EPHEMERAL_FLAG) return null;

  if (message.author?.id !== env.DISCORD_APPLICATION_ID) return null;
  const embed = message.embeds?.[0];

  if (embed?.title !== RETRY_TITLE || embed.description === undefined || embed.description.length > MAX_RATIONALE_LENGTH) return null;
  const values = new Map<string, string>([["rationale", embed.description]]);

  for (const [key, field] of SCORE_FIELDS) {
    const value = embed.fields?.find(item => item.name === field)?.value;

    if (value === undefined || value.length > 1_024) return null;
    values.set(key, value === "—" ? "" : value);
  }

  return Object.fromEntries(values);
}

function createPrivateThread(
  env: ReviewCommandEnv,
  review: TrialReviewRecord,
  staffIds: readonly string[],
  actorId: string,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<string, D1Failed, TrialStore> {
  const channelId = officersChannel(env);

  if (channelId === null) return failCause("review.createPrivateThread", new Error("The officers channel is not configured"));

  return Effect.gen(function* () {
    const created = yield* discordRequest(
      env,
      `/channels/${encodeURIComponent(channelId)}/threads`,
      "POST",
      discordMessageSchema,
      { name: `Trial review · ${review.targetName}`.slice(0, 100), type: 12, auto_archive_duration: 10080, invitable: false },
      transport,
    ).pipe(discordFailed("review.createThread"));

    const stored = yield* setTrialThread(actor(actorId), { reviewId: review.id, threadId: created.id, now });

    if (!stored) {
      yield* recoverEffectVoid(
        "review_recovery",
        "archive_duplicate_thread",
        discordRequest(env, `/channels/${encodeURIComponent(created.id)}`, "PATCH", discordMessageSchema, { archived: true }, transport),
      );
      const current = yield* getTrialReview(actor(actorId), review.id);

      if (current === null || current.threadId === null) return yield* failCause("review.createPrivateThread", new Error("Trial review thread was not stored"));

      return current.threadId;
    }

    for (const staffId of staffIds) {
      yield* discordRequest(env, `/channels/${encodeURIComponent(created.id)}/thread-members/${encodeURIComponent(staffId)}`, "PUT", Schema.Null, undefined, transport).pipe(
        Effect.catch(error => error instanceof DiscordHttpError && error.status === 404 ? Effect.void : Effect.fail(error)),
        discordFailed("review.addThreadMember"),
      );
    }

    return created.id;
  });
}

type ThreadReview = TrialReviewRecord & { readonly threadId: string };

function ensureThreadSetup(
  env: ReviewCommandEnv,
  review: ThreadReview,
  deciders: readonly TrialStaff[],
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, TrialStore> {
  const threadId = review.threadId;

  return Effect.gen(function* () {
    const existing = yield* discordRequest(
      env,
      `/channels/${encodeURIComponent(threadId)}/messages?limit=25`,
      "GET",
      threadMessageListSchema,
      undefined,
      transport,
    ).pipe(discordFailed("review.listThreadMessages"));

    const shown = deciders.slice(0, MAX_DECISION_STAFF);

    for (const message of existing) {
      const buttons = message.components?.flatMap(row => row.components ?? []) ?? [];
      const id = parseCommandId(buttons[0]?.custom_id ?? "");

      if (id?.scope !== REVIEW_SCOPE || (id.action !== "decide" && !id.action.startsWith("decide-"))) continue;

      if (id.action !== "decide" || buttons.length !== shown.length * REVIEW_DECISIONS.length) break;
      let current = true;

      for (const [staffIndex, staff] of shown.entries()) {
        for (const [decisionIndex, expectedDecision] of REVIEW_DECISIONS.entries()) {
          const button = parseCommandId(buttons[staffIndex * REVIEW_DECISIONS.length + decisionIndex]?.custom_id ?? "");

          const action = button?.scope === REVIEW_SCOPE && button.action === "decide"
            ? yield* getTrialDecisionAction(actor(staff.id), { reference: button.reference, now })
            : null;

          if (action?.reviewId !== review.id || action.decision !== expectedDecision) {
            current = false;
            break;
          }
        }

        if (!current) break;
      }

      if (current) return;
      break;
    }

    if (existing.length === 0) {
      yield* discordRequest(env, `/channels/${encodeURIComponent(threadId)}/messages`, "POST", discordMessageSchema, {
        content: trialContext(review),
        allowed_mentions: { parse: [] },
      }, transport).pipe(discordFailed("review.postContext"));
    }

    yield* postDecisionControls(env, review, deciders, now, transport);
  });
}

function trialContext(review: TrialReviewRecord): string {
  const attendance = Object.entries(review.evidence.attendance).map(([status, count]) => `${sentenceLabel(status)}: ${count}`).join(", ") || "None recorded";

  return `Trial review — ${review.targetName}\n\nEvidence\nRaid nights recorded: ${review.evidence.raids}\nAttendance: ${attendance}\n\nEach officer records their own score and reasoning. Scores don't promote anyone. Recruitment or the GM makes the final call.`;
}

const DECISION_LABELS: Readonly<Record<ReviewDecision, string>> = {
  raider: "Raider",
  extend: "Extend two nights",
  decline: "Decline",
};

const TRIAL_OUTCOME_TEXT: Readonly<Record<ReviewDecision, (member: string, extensionNights: number) => string>> = {
  raider: member => `${member} Your trial is done and you're now a Raider. Welcome to Tiger Team.`,
  extend: (member, extensionNights) => `${member} We're extending your trial by ${extensionNights > 0 ? extensionNights : 2} raid nights so we can see a bit more before we decide.`,
  decline: member => `${member} We've decided not to continue your trial. Thanks for the nights you raided with us.`,
};

function decisionLabel(decision: ReviewDecision): string {
  return DECISION_LABELS[decision];
}

function trialOutcomeText(review: Pick<TrialReviewRecord, "targetId" | "extensionNights">, decision: ReviewDecision): string {
  return TRIAL_OUTCOME_TEXT[decision](`<@${review.targetId}>`, review.extensionNights);
}

function trialOutcomeJobId(reviewId: number, decision: ReviewDecision, extensionNights: number): string {
  return `raid-command:trial-outcome:${reviewId}:${decision}:${extensionNights}`;
}

export function queueTrialOutcome(
  env: ReviewCommandEnv,
  review: Pick<TrialReviewRecord, "id" | "targetId" | "extensionNights">,
  decision: ReviewDecision,
  now: string,
): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore> {
  return Effect.gen(function* () {
    const threadId = yield* Effect.flatMap(ApplicationStore, store => store.readApplicantThreadId(review.targetId));

    yield* queueDirectMessage(env, {
      jobId: trialOutcomeJobId(review.id, decision, review.extensionNights),
      userId: review.targetId,
      fallbackChannelId: threadId,
    }, { content: trialOutcomeText(review, decision), allowed_mentions: { users: [review.targetId] } }, now);
  });
}

function postDecisionNotice(
  env: ReviewCommandEnv,
  item: DecisionDeliveryRecord & { readonly threadId: string },
  now: string,
  transport: DiscordFetch,
): Effect.Effect<string, D1Failed, PostOnceStore | TrialStore> {
  return Effect.gen(function* () {
    const jobKey = `trial-decision-notice:${item.id}`;

    const message: DiscordMessagePayload = {
      content: `Decision recorded for ${item.targetName}: ${decisionLabel(item.decision)}.`,
      allowed_mentions: { parse: [] },
    };

    const ledger = postOnceLedger({
      now: () => now,
      readResultRef: () => readDecisionNoticeRef(SYSTEM_ACTOR, item.id),
      setResultRef: (_id, receiptRef) => Effect.flatMap(
        saveDecisionNoticeRef(SYSTEM_ACTOR, { reviewId: item.id, receiptRef, now }),
        saved => saved ? Effect.void : Effect.fail(new D1Failed({ operation: "review.saveDecisionNoticeRef", cause: new Error("Trial decision notice receipt was not stored") })),
      ),
      fence: trialDecisionNoticeFence(item.id),
    });

    return yield* Effect.mapError(postOnce({ jobId: jobKey, jobKey, channelId: item.threadId, message }, {
      ledger,
      transport: discordMessages(env, transport, recoveryMessageSchema),
      botUserId: env.DISCORD_APPLICATION_ID,
    }), cause => new D1Failed({ operation: "review.postDecisionNotice", cause }));
  });
}

function deliverDecisionNotice(
  env: ReviewCommandEnv,
  item: DecisionDeliveryRecord,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, PostOnceStore | TrialStore> {
  if (item.threadId === null || item.threadId.trim().length === 0) {
    return Effect.asVoid(markDecisionNoticeDelivered(SYSTEM_ACTOR, { reviewId: item.id, now }));
  }

  if (item.noticeRef !== null) {
    return Effect.asVoid(markDecisionNoticeDelivered(SYSTEM_ACTOR, { reviewId: item.id, receiptRef: item.noticeRef, now }));
  }

  const threadId = item.threadId;

  return Effect.gen(function* () {
    const receiptRef = yield* postDecisionNotice(env, { ...item, threadId }, now, transport);

    yield* markDecisionNoticeDelivered(SYSTEM_ACTOR, { reviewId: item.id, receiptRef, now });
  });
}

function deliverDecisionOutcome(env: ReviewCommandEnv, item: DecisionDeliveryRecord, now: string): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore | TrialStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const queue = env.JOBS;
    const jobId = trialOutcomeJobId(item.id, item.decision, item.extensionNights);
    const existing = yield* jobs.get(SYSTEM_ACTOR, { id: jobId });

    if (existing === null) {
      yield* queueTrialOutcome(env, item, item.decision, now);
    } else if (existing.state === "created") {
      yield* tryD1("review.sendOutcomeJob", () => queue.send({ id: existing.id }));
    }

    yield* jobs.markEnqueued(SYSTEM_ACTOR, { id: jobId, now });
    yield* markDecisionOutcomeQueued(SYSTEM_ACTOR, { reviewId: item.id, now });
  });
}

const trialScorePostPayloadSchema = Schema.Struct({
  review_id: positiveInt,
  officer_id: Schema.String.check(Schema.isMinLength(1)),
  target_id: Schema.String.check(Schema.isMinLength(1)),
});

const decodeTrialScorePostPayload = Schema.decodeUnknownSync(trialScorePostPayloadSchema);

function hasRaiderRole(env: ReviewCommandEnv): boolean {
  return env.DISCORD_RAIDER_ROLE_ID !== undefined && env.DISCORD_RAIDER_ROLE_ID.length > 0;
}

type DeliveryFailureLog =
  | {
    readonly event: "review_decision_notice_failed";
    readonly review_id: number;
    readonly decision: ReviewDecision;
    readonly attempts: number;
    readonly state: "pending" | "failed";
    readonly reason: string | undefined;
  }
  | {
    readonly event: "review_role_delivery_failed";
    readonly review_id: number;
    readonly decision: "raider" | "decline";
    readonly attempts: number;
  };

function reportDeliveryFailureAlert(
  log: DeliveryFailureLog,
  alert: {
    readonly alertedAt: string | null;
    readonly key: string;
    readonly line: string;
    readonly record: (key: string, line: string) => Effect.Effect<boolean, D1Failed, TrialStore>;
  },
): Effect.Effect<void, never, TrialStore> {
  console.warn(JSON.stringify(log));

  if (alert.alertedAt !== null) return Effect.void;

  return alert.record(alert.key, botEventText(alert.line)).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.sync(() => { console.warn(JSON.stringify({ event: "bot_log_event_failed", key: alert.key })); })),
  );
}

function deliverDecisionDelivery(
  env: ReviewCommandEnv,
  item: DecisionDeliveryRecord,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, ApplicationStore | JobsStore | PostOnceStore | TrialStore> {
  return Effect.gen(function* () {
    const noticeDue = item.noticeState === "pending"
      && (item.noticeNextAttemptAt === null || Date.parse(item.noticeNextAttemptAt) <= Date.parse(now));

    if (noticeDue) {
      yield* deliverDecisionNotice(env, item, now, transport).pipe(
        Effect.catch(error => Effect.gen(function* () {
          const cause = error.cause;
          const terminal = cause instanceof PostOnceError && cause.reason !== "incomplete";
          const reason = cause instanceof PostOnceError ? cause.reason : undefined;
          const recorded = yield* recordDecisionNoticeFailure(SYSTEM_ACTOR, { reviewId: item.id, now, terminal });

          if (recorded !== null && recorded.attempts >= ROLE_DELIVERY_ATTEMPT_LIMIT) {
            const line = recorded.state === "failed"
              ? `Trial decision notice stopped: ${item.targetId}, review ${item.id}, ${item.decision}, after ${recorded.attempts} attempts (${reason ?? "unconfirmed"}). Check Discord before you send it again.`
              : `Trial decision notice failed: ${item.targetId}, review ${item.id}, ${item.decision}, after ${recorded.attempts} attempts. Automatic retry continues.`;

            yield* reportDeliveryFailureAlert(
              { event: "review_decision_notice_failed", review_id: item.id, decision: item.decision, attempts: recorded.attempts, state: recorded.state, reason },
              {
                alertedAt: recorded.alertedAt,
                key: `review-notice-failed:${item.id}`,
                line,
                record: (key, text) => recordDecisionNoticeAlert(SYSTEM_ACTOR, { reviewId: item.id, key, line: text, now }),
              },
            );
          }
        })),
      );
    }

    if (item.outcomeState === "pending") {
      yield* recoverEffectVoid("review_recovery", "deliver_decision_outcome", deliverDecisionOutcome(env, item, now));
    }
  });
}

const MAX_DECISION_STAFF = 8;

function scoreSummary(review: TrialReviewRecord): string {
  const intro = "Recruitment or the GM makes the call after looking at the evidence and officer scores.";

  if (review.scores.length === 0) return `${intro}\nNo officer scores yet.`;

  const lines = review.scores.map(score => {
    const parts = SCORE_FIELDS.map(([key, label]) => `${label} ${score[key]}`).join(" · ");

    return `<@${score.officerId}>: ${parts}\n> ${score.rationale.replaceAll("\n", " ").slice(0, 200)}`;
  });

  const body = `${intro}\n\nScores recorded (${review.scores.length}):\n${lines.join("\n")}`;

  return body.length > 1_800 ? `${body.slice(0, 1_797)}...` : body;
}

function postDecisionControls(
  env: ReviewCommandEnv,
  review: ThreadReview,
  deciders: readonly TrialStaff[],
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, TrialStore> {
  const threadId = review.threadId;

  return Effect.gen(function* () {
    const buttons: { readonly type: 2; readonly style: number; readonly label: string; readonly custom_id: string }[] = [];

    const shownStaff = deciders.slice(0, MAX_DECISION_STAFF);

    for (const staff of shownStaff) {
      for (const decision of REVIEW_DECISIONS) {
        const reference = randomReference();

        const action = yield* createTrialDecisionAction(actor(staff.id), {
          reviewId: review.id,
          reference,
          decision,
          now,
        });

        if (action.outcome !== "created") continue;
        const customId = yield* tryD1("review.signDecide", () => signCommandId(REVIEW_SCOPE, "decide", reference, env.FORM_SECRET));

        buttons.push({
          type: 2,
          style: decision === "decline" ? 4 : 3,
          label: `${decisionLabel(decision)} · ${staff.display_name}`.slice(0, 80),
          custom_id: customId,
        });
      }
    }

    if (buttons.length === 0) return;

    const rows: { readonly type: 1; readonly components: typeof buttons }[] = [];

    for (let index = 0; index < buttons.length; index += 5) {
      rows.push({ type: 1, components: buttons.slice(index, index + 5) });
    }

    const omitted = deciders.length - shownStaff.length;

    const overflow = omitted === 0
      ? ""
      : `\n${omitted} officer(s) have no buttons here. Recruitment or the GM can decide from this list.`;

    yield* discordRequest(env, `/channels/${encodeURIComponent(threadId)}/messages`, "POST", discordMessageSchema, {
      content: `${scoreSummary(review)}${overflow}`,
      components: rows,
      allowed_mentions: { parse: [] },
    }, transport).pipe(discordFailed("review.postControls"));
  });
}

function handleTrial(
  input: CommandInput,
  ctx: ReviewCommandServicesContext,
): Effect.Effect<Response, D1Failed, TrialStore> {
  const { env } = ctx;
  const targetId = stringOption(input, "member");

  if (targetId === undefined) return Effect.succeed(response("Pick a trial member."));

  return Effect.gen(function* () {
    const opened = yield* openTrialReview(actor(input.actorId), { targetId, now: ctx.now });

    if (opened.outcome === "self") return response("You can't review your own trial. Another officer has to do it.");

    if (opened.outcome === "not_authorized") return response("Only an officer or GM can open a trial review.");

    if (opened.outcome !== "opened" && opened.outcome !== "already_open") return response("That member isn't an active trial.");

    const review = opened.review;

    const reference = input.id;
    const action = yield* createTrialScoreAction(actor(input.actorId), { reviewId: review.id, reference, now: ctx.now });

    if (action.outcome !== "created") return response("That button isn't available anymore. Open the trial review again.");
    const customId = yield* tryD1("review.signScore", () => signCommandId(REVIEW_SCOPE, "score", reference, env.FORM_SECRET));

    return modalResponse(customId);
  });
}

const ROLE_DELIVERY_BATCH = 10;

function changeRole(
  env: ReviewCommandEnv,
  memberId: string,
  roleId: string,
  method: "PUT" | "DELETE",
  transport: DiscordFetch,
): Effect.Effect<void, Error> {
  const path = `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(memberId)}/roles/${encodeURIComponent(roleId)}`;

  return sendDiscordRequest(env, transport, method, path).pipe(
    Effect.flatMap(result =>
      (result.ok && !result.redirected) || (method === "DELETE" && result.status === 404)
        ? Effect.void
        : Effect.fail(new Error(`Discord role change failed with status ${result.status}`))),
  );
}

function ensureRoleDeliveryCurrent(
  delivery: RoleDeliveryRecord,
  now: string,
): Effect.Effect<boolean, D1Failed, TrialStore> {
  return Effect.gen(function* () {
    const check = yield* checkRoleDelivery(SYSTEM_ACTOR, {
      reviewId: delivery.trial_review_id,
      memberId: delivery.member_id,
      decision: delivery.decision,
    });

    if (check === "current") return true;

    if (check !== "inactive") {
      yield* stopRoleDelivery(SYSTEM_ACTOR, {
        reviewId: delivery.trial_review_id,
        memberId: delivery.member_id,
        reason: check,
        now,
      });
    }

    return false;
  });
}

function deliverRole(
  env: ReviewCommandEnv,
  delivery: RoleDeliveryRecord,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, TrialStore> {
  return Effect.gen(function* () {
    if (!(yield* ensureRoleDeliveryCurrent(delivery, now))) return;

    const raiderRoleId = env.DISCORD_RAIDER_ROLE_ID;

    if (delivery.decision === "raider" && !hasRaiderRole(env)) return;

    yield* Effect.gen(function* () {
      if (delivery.decision === "raider" && raiderRoleId !== undefined) {
        yield* changeRole(env, delivery.member_id, raiderRoleId, "PUT", transport).pipe(discordFailed("review.addRole"));

        if (!(yield* ensureRoleDeliveryCurrent(delivery, now))) return;
      }

      yield* changeRole(env, delivery.member_id, env.DISCORD_TRIAL_ROLE_ID, "DELETE", transport).pipe(discordFailed("review.removeRole"));
      yield* markRoleDelivered(SYSTEM_ACTOR, { reviewId: delivery.trial_review_id, memberId: delivery.member_id, now });
    }).pipe(
      Effect.catch(error => Effect.gen(function* () {
        const recorded = yield* recordRoleDeliveryFailure(SYSTEM_ACTOR, {
          reviewId: delivery.trial_review_id,
          memberId: delivery.member_id,
          reason: error.cause instanceof Error ? error.cause.name : "unknown",
          now,
        });

        if (recorded?.state === "failed") {
          yield* reportDeliveryFailureAlert(
            { event: "review_role_delivery_failed", review_id: delivery.trial_review_id, decision: delivery.decision, attempts: recorded.attempts },
            {
              alertedAt: recorded.alerted_at,
              key: `review-role-failed:${delivery.trial_review_id}:${delivery.member_id}`,
              line: `Trial role change failed: ${delivery.member_id}, review ${delivery.trial_review_id}, ${delivery.decision}, after ${recorded.attempts} attempts. Automatic retry continues.`,
              record: (key, line) => recordRoleDeliveryAlert(SYSTEM_ACTOR, { reviewId: delivery.trial_review_id, memberId: delivery.member_id, key, line, now }),
            },
          );
        }
      })),
    );
  });
}

function drainRoleDeliveries(
  env: ReviewCommandEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, TrialStore> {
  return Effect.gen(function* () {
    const pending = yield* listPendingRoleDeliveries(SYSTEM_ACTOR, {
      limit: ROLE_DELIVERY_BATCH,
      now,
      includeRaider: hasRaiderRole(env),
    });

    for (const delivery of pending) yield* deliverRole(env, delivery, now, transport);
  });
}

export function runReviewCommandMaintenance(
  env: ReviewCommandEnv,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<void, D1Failed, ReviewCommandServices> {
  return Effect.gen(function* () {
    const scorePosts = yield* Effect.flatMap(JobsStore, store =>
      store.listRecoverable(SYSTEM_ACTOR, { now, kinds: [TRIAL_SCORE_POST_JOB_KIND] }));

    for (const job of scorePosts) {
      yield* recoverEffectVoid("review_recovery", "deliver_trial_score_post", deliverTrialScorePost(env, job.id, now, transport));
    }

    const decisions = yield* listPendingDecisionDeliveries(SYSTEM_ACTOR, { limit: ROLE_DELIVERY_BATCH, now });

    for (const decision of decisions) yield* deliverDecisionDelivery(env, decision, now, transport);

    yield* drainRoleDeliveries(env, now, transport);
  });
}

export function handleReviewCommand(
  input: CommandInput,
  ctx: ReviewCommandServicesContext,
): Effect.Effect<Response | null, never, ReviewCommandServices> {
  if (input.name !== "review" || input.path[0] !== "review") return Effect.succeed(null);

  if (input.path[1] === "trial") {
    return catchReviewError(handleTrial(input, ctx));
  }

  return Effect.succeed(response("Pick a review action."));
}

type ScorePostDeliveryResult = "delivered" | "unreadable" | "no_channel" | "retry" | "failed";

function deliverTrialScorePost(
  env: ReviewCommandEnv,
  jobId: string,
  now: string,
  transport: DiscordFetch,
): Effect.Effect<ScorePostDeliveryResult, D1Failed, JobsStore | PostOnceStore | TrialStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const working = yield* jobs.claim(SYSTEM_ACTOR, { id: jobId, now });

    if (working === null) return "delivered" as const;

    const payload = yield* Effect.try({
      try: () => decodeTrialScorePostPayload(JSON.parse(working.payload)),
      catch: cause => new D1Failed({ operation: "review.decodeScorePostPayload", cause }),
    }).pipe(
      Effect.catch(error => Effect.gen(function* () {
        yield* jobs.fail(SYSTEM_ACTOR, {
          id: working.id,
          attempt: working.lease,
          now,
          error: error.cause instanceof Error ? error.cause.name : "InvalidPayload",
        });

        return null;
      })),
    );

    if (payload === null) return "retry" as const;

    return yield* Effect.gen(function* () {
      const review = yield* getTrialReview(actor(payload.officer_id), payload.review_id);

      if (review === null) {
        yield* jobs.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

        return "unreadable" as const;
      }

      if (review.status !== "open") {
        yield* jobs.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

        return "delivered" as const;
      }

      if (review.threadId === null && officersChannel(env) === null) {
        yield* jobs.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

        return "no_channel" as const;
      }

      if (working.result_ref !== null) {
        yield* jobs.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, result_ref: working.result_ref, now });

        return "delivered" as const;
      }

      const opened = yield* openTrialReview(actor(payload.officer_id), { targetId: payload.target_id, now });
      const staff = opened.outcome === "opened" || opened.outcome === "already_open" ? opened.staff : [];

      const threadId = review.threadId
        ?? (yield* createPrivateThread(env, review, staff.map(member => member.id), payload.officer_id, now, transport));

      const inThread = { ...review, threadId };

      yield* ensureThreadSetup(env, inThread, staff.filter(member => member.can_decide === 1), now, transport);

      const score = inThread.scores.find(entry => entry.officerId === payload.officer_id);

      if (score === undefined) {
        yield* jobs.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

        return "delivered" as const;
      }

      const posting = yield* jobs.startPosting(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

      if (posting === null) return "delivered" as const;

      const parts = SCORE_FIELDS.map(([key, label]) => `${label} ${score[key]}`).join(" · ");

      const message: DiscordMessagePayload = {
        content: `Score recorded by <@${payload.officer_id}>\n${parts}\n> ${score.rationale.replaceAll("\n", " ").slice(0, 1_500)}`,
        allowed_mentions: { parse: [] },
      };

      const receiptRef = yield* Effect.mapError(
        postOnce({ jobId: working.id, jobKey: working.job_key, channelId: inThread.threadId, message }, {
          ledger: jobLedger(SYSTEM_ACTOR, working.id, working.lease, () => now, "Trial score post result was not stored"),
          transport: discordMessages(env, transport),
          botUserId: env.DISCORD_APPLICATION_ID,
        }),
        cause => new D1Failed({ operation: "review.postScoreRecord", cause }),
      );

      yield* jobs.complete(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, result_ref: receiptRef, now });

      return "delivered" as const;
    }).pipe(
      Effect.catch(error => Effect.gen(function* () {
        const terminal = (error.cause instanceof PostOnceError && error.cause.reason !== "incomplete")
          || working.attempts >= MAX_JOB_ATTEMPTS;

        const settle = terminal
          ? jobs.fail(SYSTEM_ACTOR, {
            id: working.id,
            attempt: working.lease,
            now,
            error: error.cause instanceof Error ? error.cause.name : "unknown",
          })
          : jobs.retry(SYSTEM_ACTOR, { id: working.id, attempt: working.lease, now });

        yield* recoverEffectVoid("review_recovery", terminal ? "fail_trial_score_post" : "retry_trial_score_post", settle);

        return terminal ? ("failed" as const) : ("retry" as const);
      })),
    );
  });
}

function handleScoreModal(input: CommandComponentInput, ctx: ReviewCommandServicesContext, reference: string): Effect.Effect<Response, D1Failed, JobsStore | PostOnceStore | TrialStore> {
  const { env } = ctx;
  const values = scoreFields(input.values);

  if (values === null) {
    const kept = Object.fromEntries([...SCORE_FIELDS.map(([id]) => id), "rationale"].map(id => [id, input.values.get(id) ?? ""]));

    return Effect.map(
      tryD1("review.signRetry", () => signCommandId(REVIEW_SCOPE, "retry", reference, env.FORM_SECRET)),
      retryId => retryResponse("Scores go from 1 to 4, and add your reasoning.", kept, retryId),
    );
  }

  return Effect.gen(function* () {
    const action = yield* getTrialScoreAction(actor(input.actorId), { reference, now: ctx.now });

    if (action === null) return response("That score form expired. Open the trial review again.");

    const outcome = yield* saveTrialScore(actor(input.actorId), {
      reviewId: action.reviewId,
      reference,
      ...values,
      now: ctx.now,
    });

    if (outcome === "saved") {
      const delivery = yield* deliverTrialScorePost(env, trialScorePostJobId(action.reviewId, input.actorId, reference), ctx.now, ctx.transport);

      if (delivery === "unreadable") return response("Your score is saved, but the trial review can't be read anymore.");

      if (delivery === "no_channel") {
        return response("Your score is saved. No private officer thread was opened because the officers channel isn't set up.");
      }

      if (delivery === "retry") {
        return response("Your trial score is saved. Posting it to the private officer review will retry automatically.");
      }

      if (delivery === "failed") {
        return response("Your trial score is saved, but posting it to the private officer review failed.");
      }

      return response("Your trial score is saved in the private officer review.");
    }

    if (outcome === "replay") return response("That score form was already sent.");

    if (outcome === "expired") return response("That score form expired. Open the trial review again.");

    return response("That score form isn't yours.");
  });
}

function handleRetry(input: CommandComponentInput, ctx: ReviewCommandServicesContext, reference: string): Effect.Effect<Response, D1Failed, TrialStore> {
  const { env } = ctx;
  const kept = retryValues(input, env);

  if (kept === null) return Effect.succeed(response("The retry form isn't available anymore. Open the trial review again."));

  return Effect.gen(function* () {
    const action = yield* getTrialScoreAction(actor(input.actorId), { reference, now: ctx.now });

    if (action === null) return response("That score form expired. Open the trial review again.");
    const customId = yield* tryD1("review.signScore", () => signCommandId(REVIEW_SCOPE, "score", reference, env.FORM_SECRET));

    return modalResponse(customId, kept);
  });
}

function handleDecision(input: CommandComponentInput, ctx: ReviewCommandServicesContext, reference: string, requested?: string): Effect.Effect<Response, D1Failed, ReviewCommandServices> {
  const { env } = ctx;

  return Effect.gen(function* () {
    const action = yield* getTrialDecisionAction(actor(input.actorId), { reference, now: ctx.now });

    if (action === null) return response("Use the buttons with your name. If they expired, submit a score to get new ones.");

    if (requested !== undefined && requested !== action.decision) return response("That decision button isn't valid.");

    const result: DecideTrialOutcome = yield* decideTrial(actor(input.actorId), {
      reviewId: action.reviewId,
      reference,
      decision: action.decision,
      now: ctx.now,
    });

    if (result === "needs_review") return response("Record your own score before you decide this trial.");

    if (result === "not_authorized") return response("Only Recruitment or the GM can decide this trial.");

    if (result === "already_decided") return response("This trial already has a decision.");

    if (result !== "decided") return response("This trial isn't active anymore.");

    yield* deferWork(ctx.context, recoverCauseVoid("review_recovery", "deferred_decision_delivery", Effect.gen(function* () {
      const pending = yield* getPendingDecisionDelivery(SYSTEM_ACTOR, { reviewId: action.reviewId });

      if (pending !== null) yield* deliverDecisionDelivery(env, pending, ctx.now, ctx.transport);
      yield* drainRoleDeliveries(env, ctx.now, ctx.transport);
    })));

    const roleWaiting = action.decision === "raider" && !hasRaiderRole(env);

    const notice = roleWaiting
      ? " The guild's raider role is not configured, so no Discord role was changed. It will be applied once DISCORD_RAIDER_ROLE_ID is set."
      : "";

    return response(`Decision saved: ${decisionLabel(action.decision)}.${notice}`);
  });
}

function dispatchVerifiedComponent(
  input: CommandComponentInput,
  verified: VerifiedReviewCommand,
  ctx: ReviewCommandServicesContext,
): Effect.Effect<Response, never, ReviewCommandServices> {
  if (verified.action === "score") return catchReviewError(handleScoreModal(input, ctx, verified.reference));

  if (verified.action === "retry") return catchReviewError(handleRetry(input, ctx, verified.reference));

  if (verified.action === "decide") return catchReviewError(handleDecision(input, ctx, verified.reference));

  if (verified.action.startsWith("decide-")) return catchReviewError(handleDecision(input, ctx, verified.reference, verified.action.slice(7)));

  return Effect.succeed(response("That button isn't available anymore."));
}

export async function prepareReviewComponent(
  input: CommandComponentInput,
  ctx: ReviewCommandServicesContext,
): Promise<Effect.Effect<Response | null, D1Failed, ReviewCommandServices>> {
  if (!input.customId.startsWith("tiger-team:command:review:")) return Effect.succeed(null);
  const { env } = ctx;
  const verified = await verifyCommandId(input.customId, env.FORM_SECRET);

  if (verified === null || verified.scope !== REVIEW_SCOPE) return Effect.succeed(response("That button is invalid or expired."));

  return dispatchVerifiedComponent(input, verified, ctx);
}
