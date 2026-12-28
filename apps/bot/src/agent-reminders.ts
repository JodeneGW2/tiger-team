import type * as Cause from "effect/Cause";
import { toError } from "@tiger/core/error";
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { D1Failed } from "./stores/d1.ts";
import { failureOutcome, storeFailure } from "./store-effects.ts";
import { ReminderStore } from "./stores/reminder-store.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import { InvalidInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import {
  CANCEL_REMINDER_INVALID_MESSAGE,
  CANCEL_REMINDER_UNAVAILABLE_MESSAGE,
  CANCEL_REMINDER_UNKNOWN_COMMIT_MESSAGE,
  CancelReminderAccess,
  CancelReminderCommitUnknown,
  CancelReminderEvidenceUnavailable,
  MY_REMINDERS_UNAVAILABLE_MESSAGE,
  MyRemindersAccess,
  MyRemindersEvidenceUnavailable,
  REMIND_ME_INVALID_MESSAGE,
  REMIND_ME_UNAVAILABLE_MESSAGE,
  REMIND_ME_UNKNOWN_COMMIT_MESSAGE,
  REMIND_ME_ZONE_UNAVAILABLE_MESSAGE,
  RemindMeAccess,
  RemindMeCommitUnknown,
  RemindMeEvidenceUnavailable,
  cancelReminder,
  myReminders,
  projectCancelReminderTool,
  projectMyRemindersOutput,
  projectMyRemindersTool,
  projectRemindMeTool,
  remindMe,
  type CancelReminderOutput,
  type EmptyMyReminders,
  type LoadedMyReminders,
  type RefusedCancelReminder,
  type RefusedRemindMe,
  type RemindMeOutput,
  type UnavailableEvidenceCancelReminder,
  type UnavailableEvidenceMyReminders,
  type UnavailableEvidenceRemindMe,
  type UnknownCommitCancelReminder,
  type UnknownCommitRemindMe,
} from "./capabilities/reminders.ts";
import { type CancelCall, cancelReminder as cancelReminderEffect, openReminders, saveReminder as saveReminderEffect } from "./reminders.ts";

function reminderFailure<E>(
  failed: Cause.Cause<D1Failed>,
  remember: (cause: Cause.Cause<D1Failed>) => void,
  failure: () => E,
): Effect.Effect<never, E> {
  const lease = findLeaseLost(storeFailure(failed));

  if (lease !== null) return Effect.die(lease);

  remember(failed);

  return Effect.fail(failure());
}

type ReminderWriteOutcome<Applied, Refused, Unavailable, UnknownCommit> =
  | { readonly kind: "applied"; readonly decision: Applied }
  | { readonly kind: "refused"; readonly decision: Refused }
  | { readonly kind: "unavailable_evidence"; readonly decision: Unavailable; readonly cause?: Cause.Cause<D1Failed> }
  | { readonly kind: "unknown_commit"; readonly decision: UnknownCommit; readonly cause?: Cause.Cause<D1Failed> }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

function hasOutcome<T extends { readonly outcome: string }, K extends T["outcome"]>(
  value: T,
  outcome: K,
): value is Extract<T, { readonly outcome: K }> {
  return value.outcome === outcome;
}

function reminderWriteOutcome<
  Applied,
  Failure extends
    | { readonly outcome: "refused" }
    | { readonly outcome: "unavailable_evidence" }
    | { readonly outcome: "unknown_commit" },
>(
  result: Result.Result<Applied, InvalidInput | Failure>,
  cause: Cause.Cause<D1Failed> | undefined,
): ReminderWriteOutcome<
  Applied,
  Extract<Failure, { readonly outcome: "refused" }>,
  Extract<Failure, { readonly outcome: "unavailable_evidence" }>,
  Extract<Failure, { readonly outcome: "unknown_commit" }>
> {
  if (Result.isSuccess(result)) return { kind: "applied", decision: result.success };
  const decision = result.failure;

  if (decision instanceof InvalidInput) return { kind: "invalid", error: decision };

  if (hasOutcome(decision, "refused")) return { kind: "refused", decision };

  if (hasOutcome(decision, "unavailable_evidence")) return failureOutcome("unavailable_evidence", decision, cause);

  if (hasOutcome(decision, "unknown_commit")) return failureOutcome("unknown_commit", decision, cause);

  throw new Error(`Unexpected reminder outcome: ${String(decision)}`);
}

function reminderWriteReply<Applied, Unavailable extends { readonly message: string }>(
  result: ReminderWriteOutcome<Applied, { readonly message: string }, Unavailable, { readonly message: string }>,
  invalidMessage: string,
  unavailable: (decision: Unavailable) => Error,
): Effect.Effect<Applied | { readonly error: string }, Error> {
  if (result.kind === "applied") return Effect.succeed(result.decision);

  if (result.kind === "refused") return Effect.succeed({ error: result.decision.message });

  if (result.kind === "invalid") return Effect.succeed({ error: invalidMessage });

  if (result.kind === "unavailable_evidence") return Effect.fail(unavailable(result.decision));

  return Effect.fail(toError((result.cause === undefined ? undefined : storeFailure(result.cause)) ?? new Error(result.decision.message)));
}

export interface RemindMeActionRequest {
  readonly memberId: string;
  readonly requestId: string;
  readonly channelId: string;
  readonly now: string;
  readonly callId?: string | undefined;
}

export type RemindMeActionOutcome = ReminderWriteOutcome<RemindMeOutput, typeof RefusedRemindMe.Type, typeof UnavailableEvidenceRemindMe.Type, typeof UnknownCommitRemindMe.Type>;

export interface MyRemindersActionRequest {
  readonly memberId: string;
  readonly channelId: string;
}

export type MyRemindersActionOutcome =
  | { readonly kind: "loaded"; readonly decision: typeof LoadedMyReminders.Type }
  | { readonly kind: "empty"; readonly decision: typeof EmptyMyReminders.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceMyReminders.Type; readonly cause?: Cause.Cause<D1Failed> };

export interface CancelReminderActionRequest {
  readonly memberId: string;
  readonly now: string;
  readonly call?: CancelCall | undefined;
}

export type CancelReminderActionOutcome = ReminderWriteOutcome<CancelReminderOutput, typeof RefusedCancelReminder.Type, typeof UnavailableEvidenceCancelReminder.Type, typeof UnknownCommitCancelReminder.Type>;

function checkNonEmpty(value: string, label: string): D1Failed | null {
  return value.trim() === "" ? new D1Failed({ operation: "agent-reminders.validate", cause: new Error(`Reminder ${label} must not be empty.`) }) : null;
}

export function runRemindMe(
  request: RemindMeActionRequest,
  input: Schema.Json,
): Effect.Effect<RemindMeActionOutcome, D1Failed, ReminderStore> {
  const invalid = checkNonEmpty(request.memberId, "actor memberId")
    ?? checkNonEmpty(request.requestId, "requestId")
    ?? checkNonEmpty(request.channelId, "channelId");

  if (invalid !== null) return Effect.fail(invalid);

  return Effect.gen(function* () {
    const store = yield* ReminderStore;
    const stores = yield* Effect.context<ReminderStore>();
    let cause: Cause.Cause<D1Failed> | undefined;

    const services = Context.make(RequestTime, { now: request.now }).pipe(
      Context.add(RemindMeAccess, {
        timing: body => store.readTiming(request.memberId, request.requestId, request.callId ?? null, request.channelId, body).pipe(
          Effect.map(row => {
            if (!row || row.timeZone === null || row.createdAt === null || row.dueAt === null) return { memberZone: row?.memberZone ?? null };

            return { memberZone: row.memberZone, original: { timeZone: row.timeZone, zoneSource: row.zoneSource, createdAt: row.createdAt, dueAt: row.dueAt } };
          }),
          Effect.catchCause(failed => reminderFailure(failed, error => { cause = error; }, () => new RemindMeEvidenceUnavailable({
            reason: "zone",
            message: REMIND_ME_ZONE_UNAVAILABLE_MESSAGE,
          }))),
        ),
        save: values => Effect.suspend(() => {
          let dispatched = false;
          const callId = request.callId ?? crypto.randomUUID();

          return Effect.provideContext(saveReminderEffect({
            ...values,
            memberId: request.memberId,
            requestId: request.requestId,
            channelId: request.channelId,
            callId,
          }, () => { dispatched = true; }), stores).pipe(
            Effect.catchCause(failed => reminderFailure(failed, error => { cause = error; }, () => dispatched
              ? new RemindMeCommitUnknown({ message: REMIND_ME_UNKNOWN_COMMIT_MESSAGE })
              : new RemindMeEvidenceUnavailable({ reason: "prepare", message: REMIND_ME_UNAVAILABLE_MESSAGE }))),
          );
        }),
      }),
    );

    return reminderWriteOutcome(yield* Effect.result(runEffect(remindMe, input, services)), cause);
  });
}

export function runMyReminders(
  { memberId, channelId }: MyRemindersActionRequest,
): Effect.Effect<MyRemindersActionOutcome, D1Failed, ReminderStore> {
  const invalid = checkNonEmpty(memberId, "actor memberId");

  if (invalid !== null) return Effect.fail(invalid);

  return Effect.gen(function* () {
    const stores = yield* Effect.context<ReminderStore>();
    let cause: Cause.Cause<D1Failed> | undefined;

    const services = Context.make(MyRemindersAccess, {
      read: () => Effect.provideContext(openReminders(memberId, channelId), stores).pipe(
        Effect.catchCause(failed => reminderFailure(failed, error => { cause = error; }, () => new MyRemindersEvidenceUnavailable({
          reason: "read",
          message: MY_REMINDERS_UNAVAILABLE_MESSAGE,
        }))),
      ),
    });

    const result = yield* Effect.result(runEffect(myReminders, null, services));

    if (Result.isSuccess(result)) {
      return result.success.outcome === "loaded"
        ? { kind: "loaded", decision: result.success }
        : { kind: "empty", decision: result.success };
    }

    if (result.failure instanceof InvalidInput) return yield* Effect.fail(new D1Failed({ operation: "agent-reminders.myReminders", cause: result.failure }));

    return failureOutcome("unavailable_evidence", result.failure, cause);
  });
}

export function runCancelReminder(
  request: CancelReminderActionRequest,
  input: Schema.Json,
): Effect.Effect<CancelReminderActionOutcome, D1Failed, ReminderStore> {
  const invalid = checkNonEmpty(request.memberId, "actor memberId");

  if (invalid !== null) return Effect.fail(invalid);

  return Effect.gen(function* () {
    const stores = yield* Effect.context<ReminderStore>();
    let cause: Cause.Cause<D1Failed> | undefined;

    const services = Context.make(RequestTime, { now: request.now }).pipe(
      Context.add(CancelReminderAccess, {
        cancel: (reminderId, now) => Effect.suspend(() => {
          let dispatched = false;

          return Effect.provideContext(cancelReminderEffect(request.memberId, reminderId, now, request.call, () => { dispatched = true; }), stores).pipe(
            Effect.catchCause(failed => reminderFailure(failed, error => { cause = error; }, () => dispatched
              ? new CancelReminderCommitUnknown({ message: CANCEL_REMINDER_UNKNOWN_COMMIT_MESSAGE })
              : new CancelReminderEvidenceUnavailable({ reason: "prepare", message: CANCEL_REMINDER_UNAVAILABLE_MESSAGE }))),
          );
        }),
      }),
    );

    return reminderWriteOutcome(yield* Effect.result(runEffect(cancelReminder, input, services)), cause);
  });
}

interface ReminderToolsContext {
  readonly requester: string;
  readonly requestId: string;
  readonly channelId: string;
  readonly now: string;
}

export function reminderTools(context: ReminderToolsContext): ReadOnlyTextTool<Error, ReminderStore>[] {
  const { requester, requestId, channelId, now } = context;

  return [
    projectRemindMeTool((input, call) => Effect.flatMap(runRemindMe({
      memberId: requester,
      requestId,
      channelId,
      now,
      callId: call?.id,
    }, input), result => reminderWriteReply(
      result,
      REMIND_ME_INVALID_MESSAGE,
      decision => new RemindMeEvidenceUnavailable({ reason: decision.reason, message: decision.message }),
    ))),
    projectMyRemindersTool(() => Effect.flatMap(runMyReminders({ memberId: requester, channelId }), result =>
      Match.value(result).pipe(
        Match.discriminator("kind")("loaded", "empty", current => Effect.succeed(projectMyRemindersOutput(current.decision))),
        Match.discriminatorsExhaustive("kind")({
          unavailable_evidence: current => Effect.fail(new MyRemindersEvidenceUnavailable({ reason: current.decision.reason, message: current.decision.message })),
        }),
      ))),
    projectCancelReminderTool((input, call) => Effect.flatMap(runCancelReminder({
      memberId: requester,
      now,
      call: call === undefined ? undefined : { requestId, callId: call.id },
    }, input), result => reminderWriteReply(
      result,
      CANCEL_REMINDER_INVALID_MESSAGE,
      decision => new CancelReminderEvidenceUnavailable({ reason: decision.reason, message: decision.message }),
    ))),
  ];
}
