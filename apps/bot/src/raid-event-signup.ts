import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { Temporal } from "@js-temporal/polyfill";
import { sha256Hex } from "@tiger/core/crypto";
import { recordWithdrawal, type WithdrawSource } from "./raid-signup-evidence.ts";
import { declineRaid, signup, withdrawSignup } from "./domain/raid-commands.ts";
import type { RaidCommandRecord, RaidRole, SignupOutcome } from "./stores/raid-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventProjectionStore } from "./stores/event-projection-store.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { RosterStore } from "./stores/roster-store.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { legacySignupRequestId, type EventSignupChoice, type EventSignupSource } from "./capabilities/event-signup.ts";
import type { EventActionCause, EventMemberEnv } from "./events-access.ts";
import type { EventNamespace } from "./events-object.ts";
import { raidEventId } from "./events-raid-record.ts";
import { raidEventRole } from "./events-domain.ts";
import { changeRaidEventSignup, syncRaidMemberSignup } from "./events-runs.ts";
import { projectSignupCharacter } from "./events-signup-projection.ts";
import { runEventSignup } from "./events-signup-action.ts";
import { INVALID_SIGNUP_OPERATION_ERROR, SIGNUP_OPERATION_CONFLICT_ERROR, type SignupOperation } from "./events-signup-owner.ts";

export type RaidEventSignupStores = EventAccessStore | EventProjectionStore | EventRaidStore | RaidStore | RosterStore;

export type RaidSignupServicesEnv = Omit<EventMemberEnv, "FORM_SECRET"> & { readonly FORM_SECRET?: string; readonly EVENT_OBJECT?: EventNamespace };

export type RaidSignupActionSource = "command" | "reminder" | "away";

export interface RaidSignupInteraction {
  readonly id: string;
  readonly source: RaidSignupActionSource | "chat";
}

export type RaidSignupPlacement = "confirmed" | "waiting";

export type RaidSignupDecision =
  | { readonly kind: "outcome"; readonly outcome: SignupOutcome; readonly replayed: boolean; readonly placement?: RaidSignupPlacement | undefined }
  | { readonly kind: "conflict"; readonly error: string }
  | { readonly kind: "invalid"; readonly error: string };

type RaidSignupChoice =
  | {
    readonly action: "signup";
    readonly seenConfirmedProposals: readonly string[];
    readonly characterId: number;
    readonly role: RaidRole;
    readonly eventRole: "tank" | "healer" | "dps";
  }
  | { readonly action: "withdraw" };

export type RaidSignupIdentity =
  | { readonly kind: "operation"; readonly operation: SignupOperation }
  | { readonly kind: "interaction"; readonly interaction: RaidSignupInteraction };

type ResolvedOperation =
  | { readonly kind: "none" }
  | { readonly kind: "operation"; readonly operation: SignupOperation }
  | { readonly kind: "invalid" };

interface AppliedRaidEvent {
  readonly after: { readonly optionId: string; readonly status: "confirmed" | "waiting" } | null;
  readonly version: number;
  readonly decisionSeq: number | undefined;
  readonly replayed: boolean;
  readonly released: boolean;
  readonly keyed: boolean;
}

type RaidEventStep =
  | { readonly kind: "applied"; readonly applied: AppliedRaidEvent }
  | { readonly kind: "done"; readonly decision: RaidSignupDecision };

interface WithdrawalStep {
  readonly decision: RaidSignupDecision;
  readonly recordEvidence: boolean;
}

function refusalOutcome(status: number, raid: RaidCommandRecord, now: string): SignupOutcome {
  if (status === 401 || status === 403) return "not_authorized";

  if (status === 404) return "raid_missing";

  return Date.parse(raid.starts_at) <= Date.parse(now) ? "past" : "closed";
}

function failRaidSignupAction(operation: string, cause: EventActionCause): D1Failed {
  if (cause instanceof Error) return cause instanceof D1Failed ? cause : new D1Failed({ operation, cause });

  if (cause.kind === "store") return cause.error;

  return new D1Failed({ operation, cause: cause.cause });
}

function signupSourceFor(identity: RaidSignupIdentity): EventSignupSource {
  if (identity.kind === "operation") return "command";

  return identity.interaction.source === "away" ? "reminder" : identity.interaction.source;
}

function executeRaidEvent<R>(
  env: RaidSignupServicesEnv & { readonly FORM_SECRET: string },
  transport: DiscordFetch<R>,
  memberId: string,
  raid: RaidCommandRecord,
  eventId: string,
  choice: RaidSignupChoice,
  now: string,
  source: EventSignupSource,
  resolved: Exclude<ResolvedOperation, { readonly kind: "invalid" }>,
): Effect.Effect<RaidEventStep, D1Failed, EventAccessStore | EventRaidStore | R> {
  return Effect.gen(function* () {
    if (resolved.kind === "none") {
      const role = choice.action === "signup" ? choice.eventRole : null;
      const change = yield* changeRaidEventSignup(env, transport, eventId, memberId, role, now);

      if ("error" in change) {
        return { kind: "done", decision: { kind: "outcome", outcome: refusalOutcome(change.status, raid, now), replayed: false } };
      }

      return {
        kind: "applied",
        applied: {
          after: change.event.attendees.find(attendee => attendee.memberId === memberId) ?? null,
          version: change.event.version,
          decisionSeq: change.decisionSeq,
          replayed: false,
          released: change.released,
          keyed: false,
        },
      };
    }

    const operationId = legacySignupRequestId(source, resolved.operation);

    if (operationId === null) return { kind: "done", decision: { kind: "invalid", error: INVALID_SIGNUP_OPERATION_ERROR } };

    const actionChoice: EventSignupChoice = choice.action === "signup"
      ? { kind: "signup", option: choice.eventRole, characterId: choice.characterId }
      : { kind: "withdraw" };

    const result = yield* runEventSignup(env, transport, {
      memberId,
      eventId,
      choice: actionChoice,
      operationId,
      legacyOperation: resolved.operation,
      character: choice.action === "signup"
        ? { raidId: raid.id, characterId: choice.characterId, seenConfirmedProposals: choice.seenConfirmedProposals }
        : undefined,
      source,
      now,
    });

    return yield* Match.value(result).pipe(
      Match.discriminatorsExhaustive("kind")({
        invalid: (): Effect.Effect<RaidEventStep, D1Failed, EventRaidStore> => Effect.succeed({ kind: "done", decision: { kind: "invalid", error: INVALID_SIGNUP_OPERATION_ERROR } }),
        refused: (current): Effect.Effect<RaidEventStep, D1Failed, EventRaidStore> => {
          if (current.decision.reason === "key_conflict") return Effect.succeed({ kind: "done", decision: { kind: "conflict", error: current.decision.message } });

          if (current.decision.status === 400 && current.decision.message === INVALID_SIGNUP_OPERATION_ERROR) {
            return Effect.succeed({ kind: "done", decision: { kind: "invalid", error: current.decision.message } });
          }

          return Effect.succeed({ kind: "done", decision: { kind: "outcome", outcome: refusalOutcome(current.decision.status, raid, now), replayed: current.decision.replayed } });
        },
        unavailable_evidence: (current): Effect.Effect<RaidEventStep, D1Failed, EventRaidStore> => {
          if (current.cause !== undefined) return Effect.fail(failRaidSignupAction("raid-event-signup.unavailableEvidence", current.cause));

          return Effect.succeed({ kind: "done", decision: { kind: "outcome", outcome: env.EVENT_OBJECT === undefined ? "raid_missing" : "not_authorized", replayed: false } });
        },
        unknown_commit: (current): Effect.Effect<RaidEventStep, D1Failed, EventRaidStore> =>
          Effect.fail(current.cause !== undefined
            ? failRaidSignupAction("raid-event-signup.unknownCommit", current.cause)
            : new D1Failed({ operation: "raid-event-signup.unknownCommit", cause: new Error(current.decision.message) })),
        applied: (current): Effect.Effect<RaidEventStep, D1Failed, EventRaidStore> => Effect.gen(function* () {
          const { receipt, replayed } = current.decision;

          if (!replayed) yield* syncRaidMemberSignup(current.event, memberId, now, receipt.decisionSeq);

          return {
            kind: "applied",
            applied: {
              after: receipt.after,
              version: receipt.eventVersion,
              decisionSeq: receipt.decisionSeq,
              replayed,
              released: current.released,
              keyed: true,
            },
          };
        }),
      }),
    );
  });
}

async function resolveOperation(
  identity: RaidSignupIdentity | undefined,
  eventId: string,
  raidId: number,
  memberId: string,
  choice: RaidSignupChoice,
): Promise<ResolvedOperation> {
  if (identity === undefined) return { kind: "none" };

  if (identity.kind === "operation") return { kind: "operation", operation: identity.operation };
  const { id, source } = identity.interaction;

  if (id.length === 0 || id.trim() !== id) return { kind: "invalid" };

  const scope = JSON.stringify({
    v: 1,
    surface: "discord",
    source,
    eventId,
    memberId,
    interactionId: id,
  });

  const canonical = choice.action === "signup"
    ? JSON.stringify({
      v: 1,
      surface: "discord",
      source,
      action: "signup",
      eventId,
      raidId,
      memberId,
      characterId: choice.characterId,
      role: choice.role,
      eventRole: choice.eventRole,
    })
    : JSON.stringify({
      v: 1,
      surface: "discord",
      source,
      action: "withdraw",
      eventId,
      raidId,
      memberId,
    });

  const [idHash, digest] = await Promise.all([sha256Hex(scope), sha256Hex(canonical)]);

  return { kind: "operation", operation: { id: `discord:${source}:${idHash}`, digest } };
}

export interface SignupDeadlineRaid {
  readonly starts_at: string;
  readonly ends_at: string;
  readonly is_optional: number;
  readonly event_id?: string | null | undefined;
  readonly signup_closes_at?: string | null | undefined;
}

export function cutoffFor(raid: Pick<SignupDeadlineRaid, "starts_at">, timeZone: string): string | null {
  try {
    let date = Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(timeZone).toPlainDate();

    while (date.dayOfWeek !== 7) date = date.subtract({ days: 1 });

    return date.toZonedDateTime({ timeZone, plainTime: "20:00" }).toInstant().toString();
  } catch {
    return null;
  }
}

export function resolveSignupDeadline(raid: SignupDeadlineRaid, timeZone = GUILD_TIME_ZONE): string | null {
  const startMs = Date.parse(raid.starts_at);
  const endMs = Date.parse(raid.ends_at);

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;

  if (raid.event_id !== undefined && raid.event_id !== null) {
    const close = raid.signup_closes_at ?? raid.starts_at;
    const closeMs = Date.parse(close);

    if (!Number.isFinite(closeMs)) return null;

    return new Date(Math.min(closeMs, endMs)).toISOString();
  }

  if (raid.is_optional === 1) {
    const sunday = cutoffFor(raid, timeZone);

    if (sunday === null) return null;
    const sundayMs = Date.parse(sunday);

    if (!Number.isFinite(sundayMs)) return null;

    return new Date(Math.min(sundayMs, startMs)).toISOString();
  }

  return new Date(startMs).toISOString();
}

const SIGNUP_OUTCOMES: readonly SignupOutcome[] = [
  "signed",
  "withdrawn",
  "not_authorized",
  "no_character",
  "role_mismatch",
  "raid_missing",
  "cancelled",
  "past",
  "closed",
  "not_eligible",
];

function parseSignupOutcome(value: string): SignupOutcome {
  return SIGNUP_OUTCOMES.find(outcome => outcome === value) ?? "closed";
}

function parsePlacement(value: string | null): RaidSignupPlacement | undefined {
  return value === "confirmed" || value === "waiting" ? value : undefined;
}

function replayLegacyReceipt(
  raidId: number,
  memberId: string,
  operation: SignupOperation,
): Effect.Effect<RaidSignupDecision | null, D1Failed, RosterStore> {
  return Effect.gen(function* () {
    const roster = yield* RosterStore;
    const saved = yield* roster.readLegacySignupReceipt(raidId, memberId, operation.id);

    if (saved === null) return null;

    if (saved.digest !== operation.digest) return { kind: "conflict", error: SIGNUP_OPERATION_CONFLICT_ERROR };
    const placement = parsePlacement(saved.placement);

    return placement === undefined
      ? { kind: "outcome", outcome: parseSignupOutcome(saved.outcome), replayed: true }
      : { kind: "outcome", outcome: parseSignupOutcome(saved.outcome), replayed: true, placement };
  });
}

export function applyRaidSignup<R>(
  env: RaidSignupServicesEnv,
  transport: DiscordFetch<R>,
  memberId: string,
  raid: RaidCommandRecord,
  character: { readonly id: number; readonly role: RaidRole },
  now: string,
  identity?: RaidSignupIdentity,
): Effect.Effect<RaidSignupDecision, D1Failed, RaidEventSignupStores | R> {
  return Effect.gen(function* () {
    const eventId = yield* raidEventId(raid.id);

    if (eventId === null) {
      const legacyChoice: RaidSignupChoice = {
        action: "signup",
        characterId: character.id,
        role: character.role,
        eventRole: raidEventRole(character.role),
        seenConfirmedProposals: [],
      };

      const resolved = yield* tryD1("raid-event-signup.resolveLegacyOperation", () =>
        resolveOperation(identity, `legacy:${raid.id}`, raid.id, memberId, legacyChoice),
      );

      if (resolved.kind === "invalid") return { kind: "invalid", error: INVALID_SIGNUP_OPERATION_ERROR };

      if (resolved.kind === "operation") {
        const replayed = yield* replayLegacyReceipt(raid.id, memberId, resolved.operation);

        if (replayed !== null) return replayed;
      }

      const cutoff = resolveSignupDeadline({ ...raid, event_id: null }, GUILD_TIME_ZONE);
      const receipt = resolved.kind === "operation" ? { operationId: resolved.operation.id, digest: resolved.operation.digest } : undefined;

      const outcome = cutoff === null
        ? "closed"
        : yield* signup({ member_id: memberId }, { raidId: raid.id, characterId: character.id, role: character.role, state: "in", now, cutoffAt: cutoff, receipt });

      const placement: RaidSignupPlacement | undefined = outcome === "signed" ? "confirmed" : undefined;

      if (resolved.kind === "operation" && outcome !== "signed") {
        const roster = yield* RosterStore;

        yield* roster.saveLegacySignupReceipt(raid.id, memberId, resolved.operation.id, resolved.operation.digest, outcome, null, now);
      }

      return placement === undefined
        ? { kind: "outcome", outcome, replayed: false }
        : { kind: "outcome", outcome, replayed: false, placement };
    }

    if (raid.status === "cancelled") return { kind: "outcome", outcome: "cancelled", replayed: false };
    const roster = yield* RosterStore;
    const owned = yield* roster.ownsActiveCharacterWithRole(character.id, memberId, character.role);

    if (!owned) return { kind: "outcome", outcome: "no_character", replayed: false };

    if (env.FORM_SECRET === undefined || env.FORM_SECRET === "") return { kind: "outcome", outcome: "raid_missing", replayed: false };
    const eventRole = raidEventRole(character.role);
    const seenConfirmedProposals = yield* roster.confirmedProposalsForMember(raid.id, memberId);
    const choice: RaidSignupChoice = { action: "signup", characterId: character.id, role: character.role, eventRole, seenConfirmedProposals };
    const resolved = yield* tryD1("raid-event-signup.resolveOperation", () => resolveOperation(identity, eventId, raid.id, memberId, choice));

    if (resolved.kind === "invalid") return { kind: "invalid", error: INVALID_SIGNUP_OPERATION_ERROR };
    const source: EventSignupSource = identity === undefined ? "command" : signupSourceFor(identity);

    const step = yield* executeRaidEvent(
      { ...env, FORM_SECRET: env.FORM_SECRET },
      transport,
      memberId,
      raid,
      eventId,
      choice,
      now,
      source,
      resolved,
    );

    if (step.kind === "done") return step.decision;
    const { applied } = step;

    if (!applied.replayed && applied.after !== null) {
      yield* projectSignupCharacter({
        eventId,
        raidId: raid.id,
        memberId,
        characterId: character.id,
        optionId: applied.after.optionId,
        status: applied.after.status,
        version: applied.version,
        decisionSeq: applied.decisionSeq,
        now,
        seenConfirmedProposals,
      });
    }

    const placement = applied.after?.status;

    return placement === undefined
      ? { kind: "outcome", outcome: "signed", replayed: applied.replayed }
      : { kind: "outcome", outcome: "signed", replayed: applied.replayed, placement };
  });
}

export function applyRaidWithdrawal<R>(
  env: RaidSignupServicesEnv,
  transport: DiscordFetch<R>,
  memberId: string,
  raid: RaidCommandRecord,
  now: string,
  source: WithdrawSource,
  identity?: RaidSignupIdentity,
): Effect.Effect<RaidSignupDecision, D1Failed, RaidEventSignupStores | R> {
  return Effect.gen(function* () {
    const { decision, recordEvidence } = yield* endAnswer(env, transport, memberId, raid, now, source, identity);

    if (recordEvidence && decision.kind === "outcome" && decision.outcome === "withdrawn" && !decision.replayed) {
      yield* recordWithdrawal(raid.id, memberId, now, source);
    }

    return decision;
  });
}

function endAnswer<R>(
  env: RaidSignupServicesEnv,
  transport: DiscordFetch<R>,
  memberId: string,
  raid: RaidCommandRecord,
  now: string,
  source: WithdrawSource,
  identity: RaidSignupIdentity | undefined,
): Effect.Effect<WithdrawalStep, D1Failed, EventAccessStore | EventRaidStore | RaidStore | RosterStore | R> {
  return Effect.gen(function* () {
    const eventId = yield* raidEventId(raid.id);

    if (eventId === null) {
      const resolved = yield* tryD1("raid-event-signup.resolveLegacyWithdrawOperation", () =>
        resolveOperation(identity, `legacy:${raid.id}`, raid.id, memberId, { action: "withdraw" }),
      );

      if (resolved.kind === "invalid") return { decision: { kind: "invalid", error: INVALID_SIGNUP_OPERATION_ERROR }, recordEvidence: false };

      if (resolved.kind === "operation") {
        const replayed = yield* replayLegacyReceipt(raid.id, memberId, resolved.operation);

        if (replayed !== null) return { decision: replayed, recordEvidence: false };
      }

      const cutoff = resolveSignupDeadline({ ...raid, event_id: null }, GUILD_TIME_ZONE);
      const receipt = resolved.kind === "operation" ? { operationId: resolved.operation.id, digest: resolved.operation.digest } : undefined;

      if (cutoff === null) return { decision: { kind: "outcome", outcome: "closed", replayed: false }, recordEvidence: false };
      const result = yield* withdrawSignup({ member_id: memberId }, raid.id, now, cutoff, receipt);

      const outcome = result === "no_character" && raid.is_optional === 0 && source !== "command"
        ? yield* declineRaid({ member_id: memberId }, raid.id, now, cutoff, receipt)
        : result;

      if (resolved.kind === "operation" && outcome !== "withdrawn") {
        const roster = yield* RosterStore;

        yield* roster.saveLegacySignupReceipt(raid.id, memberId, resolved.operation.id, resolved.operation.digest, outcome, null, now);
      }

      return { decision: { kind: "outcome", outcome, replayed: false }, recordEvidence: outcome === "withdrawn" };
    }

    if (raid.status === "cancelled") return { decision: { kind: "outcome", outcome: "cancelled", replayed: false }, recordEvidence: false };

    if (env.FORM_SECRET === undefined || env.FORM_SECRET === "") return { decision: { kind: "outcome", outcome: "raid_missing", replayed: false }, recordEvidence: false };
    const resolved = yield* tryD1("raid-event-signup.resolveOperation", () => resolveOperation(identity, eventId, raid.id, memberId, { action: "withdraw" }));

    if (resolved.kind === "invalid") return { decision: { kind: "invalid", error: INVALID_SIGNUP_OPERATION_ERROR }, recordEvidence: false };

    const step = yield* executeRaidEvent(
      { ...env, FORM_SECRET: env.FORM_SECRET },
      transport,
      memberId,
      raid,
      eventId,
      { action: "withdraw" },
      now,
      source,
      resolved,
    );

    if (step.kind === "done") return { decision: step.decision, recordEvidence: false };
    const { applied } = step;

    if (applied.released) return { decision: { kind: "outcome", outcome: "withdrawn", replayed: applied.replayed }, recordEvidence: !applied.keyed };

    if (applied.replayed || applied.keyed) return { decision: { kind: "outcome", outcome: "no_character", replayed: applied.replayed }, recordEvidence: false };
    const roster = yield* RosterStore;

    if (source !== "reminder" || raid.is_optional === 0 || (yield* roster.hasSignup(raid.id, memberId))) {
      return { decision: { kind: "outcome", outcome: "no_character", replayed: false }, recordEvidence: false };
    }

    const declined = yield* declineRaid({ member_id: memberId }, raid.id, now, raid.starts_at);

    if (declined !== "withdrawn") return { decision: { kind: "outcome", outcome: declined === "not_authorized" ? "no_character" : declined, replayed: false }, recordEvidence: false };
    const savedState = yield* roster.readSignupState(raid.id, memberId);
    const savedOut = savedState === "out";

    return { decision: { kind: "outcome", outcome: savedOut ? "withdrawn" : "closed", replayed: false }, recordEvidence: savedOut };
  });
}
