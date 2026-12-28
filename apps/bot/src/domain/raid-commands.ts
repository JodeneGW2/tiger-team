import { Temporal } from "@js-temporal/polyfill";
import { validTimeZone } from "../stores/time-zone.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Effect from "effect/Effect";
import { D1Failed } from "../stores/d1.ts";
import type { Actor } from "../stores/jobs-store.ts";
import {
  MAX_MEMBER_ATTENDANCE_LIMIT,
  RAID_GROUPS,
  RaidStore,
  RaidStoreError,
  RaidStoreRangeError,
  isAttendanceStatus,
  isValidBuildRosterInput,
  isValidCreateRaidInput,
  isValidRaidInstant,
  isValidSignupRoleAndState,
  parseLocalDateRange,
  retryCutoff,
  type ActionOutcome,
  type AttendanceInput,
  type AttendanceOutcome,
  type AttendanceRow,
  type BuildRosterInput,
  type BuildRosterOutcome,
  type CancelRaidInput,
  type CancelRaidOutcome,
  type ConfirmProposalInput,
  type CreateActionInput,
  type CreateRaidInput,
  type CreateRaidOutcome,
  type LegacySignupReceiptWrite,
  type MemberAttendanceRead,
  type PendingRosterProposalCardIntent,
  type ProposalMutationOutcome,
  type RaidCommandRecord,
  type RaidDefaultCandidate,
  type RaidRosterProposal,
  type RaidRosterRecord,
  type RosterProposalCardIntentState,
  type SetSignupGroupsOutcome,
  type SignupGroup,
  type SignupInput,
  type SignupOutcome,
  type SwapProposalInput,
} from "../stores/raid-store.ts";

const mapRaidError = (error: D1Failed): D1Failed => {
  if (error.cause instanceof RaidStoreRangeError) {
    return new D1Failed({ operation: error.operation, cause: new RangeError(error.cause.reason) });
  }

  if (error.cause instanceof RaidStoreError) {
    return new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) });
  }

  return error;
};

const withRaid = <A>(
  run: (store: typeof RaidStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, RaidStore> =>
  Effect.flatMap(RaidStore, run).pipe(Effect.mapError(mapRaidError));

export const raidIsHeld = (raidId: number): Effect.Effect<boolean, D1Failed, RaidStore> =>
  withRaid(store => store.raidIsHeld(raidId));

export const readRaid = (raidId: number): Effect.Effect<RaidCommandRecord | null, D1Failed, RaidStore> =>
  withRaid(store => store.readRaid(raidId));

export const resolveCommandRaids = (
  selector: string | undefined,
  now: string,
  timeZone: string = GUILD_TIME_ZONE,
  viewer = "",
): Effect.Effect<readonly RaidCommandRecord[], D1Failed, RaidStore> => {
  if (!validTimeZone(timeZone) || !isValidRaidInstant(now)) return Effect.succeed([]);

  return withRaid(store => store.resolveCommandRaids(selector, now, timeZone, viewer));
};

export type RaidWriteSelection =
  | { readonly kind: "selected"; readonly raid: RaidCommandRecord }
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous"; readonly raids: readonly RaidCommandRecord[] };

export const NO_STARTED_RAID_MESSAGE = "No matching raid has started. Nothing changed.";

const MAX_AMBIGUOUS_RAID_CHOICES = 10;

const MAX_AMBIGUOUS_TITLE_CHARS = 80;

export function formatAmbiguousRaidChoices(raids: readonly RaidCommandRecord[], labelOf: (raid: RaidCommandRecord) => string): string {
  const shown = raids.slice(0, MAX_AMBIGUOUS_RAID_CHOICES).map(raid => {
    const raw = labelOf(raid);
    const label = raw.length > MAX_AMBIGUOUS_TITLE_CHARS ? `${raw.slice(0, MAX_AMBIGUOUS_TITLE_CHARS - 1)}…` : raw;

    return `• #${raid.id} · ${label}`;
  });

  if (raids.length > MAX_AMBIGUOUS_RAID_CHOICES) {
    shown.push(`• … and ${raids.length - MAX_AMBIGUOUS_RAID_CHOICES} more.`);
  }

  return shown.join("\n");
}

function formatAmbiguousRaidWrite(raids: readonly RaidCommandRecord[]): string {
  const choices = formatAmbiguousRaidChoices(raids, raid => (raid.title.length > 0 ? raid.title : raid.instance));

  return `More than one raid matches. Choose a raid ID:\n${choices}\nNothing changed.`;
}

export function raidWriteSelectionMessage(selection: Exclude<RaidWriteSelection, { readonly kind: "selected" }>): string {
  return selection.kind === "missing" ? NO_STARTED_RAID_MESSAGE : formatAmbiguousRaidWrite(selection.raids);
}

function parseInstant(now: string): Temporal.Instant | null {
  try {
    return Temporal.Instant.from(now);
  } catch {
    return null;
  }
}

export function resolveRaidWrite(
  selector: string | undefined,
  now: string,
  viewer: string,
): Effect.Effect<RaidWriteSelection, D1Failed, RaidStore> {
  const instant = parseInstant(now);

  if (instant === null) return Effect.succeed({ kind: "missing" });

  if (selector === undefined) {
    return withRaid(store => store.readLatestStartedRaids(now)).pipe(
      Effect.map(raids => {
        const [first] = raids;

        if (first === undefined) return { kind: "missing" };

        return raids.length === 1 ? { kind: "selected", raid: first } : { kind: "ambiguous", raids };
      }),
    );
  }

  const trimmed = selector.trim();

  if (/^\d+$/u.test(trimmed)) {
    return withRaid(store => store.resolveCommandRaids(trimmed, now, GUILD_TIME_ZONE, viewer)).pipe(
      Effect.map(raids => {
        const [first] = raids;

        return raids.length === 1 && first !== undefined ? { kind: "selected", raid: first } : { kind: "missing" };
      }),
    );
  }

  const range = parseLocalDateRange(trimmed);

  if (range !== null) {
    return withRaid(store => store.raidsBetween(range.from, range.to, false, "")).pipe(
      Effect.map(raids => {
        const started = raids.filter(raid => Date.parse(raid.starts_at) <= instant.epochMilliseconds);
        const [first] = started;

        if (first === undefined) return { kind: "missing" };

        return started.length === 1 ? { kind: "selected", raid: first } : { kind: "ambiguous", raids: started };
      }),
    );
  }

  return Effect.succeed({ kind: "missing" });
}

export type WithdrawalRaidSelection =
  | { readonly kind: "selected"; readonly raids: readonly RaidCommandRecord[] }
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous"; readonly raids: readonly RaidCommandRecord[] };

export function resolveWithdrawalRaids(
  selector: string | undefined,
  now: string,
): Effect.Effect<WithdrawalRaidSelection, D1Failed, RaidStore> {
  const instant = parseInstant(now);

  if (instant === null) return Effect.succeed({ kind: "missing" });

  const normalized = selector === undefined ? "next" : selector.trim().toLowerCase();

  if (normalized === "next") {
    return withRaid(store => store.readNextUpcomingRaids(now)).pipe(
      Effect.map(raids => {
        if (raids.length === 0) return { kind: "missing" };

        return raids.length === 1 ? { kind: "selected", raids } : { kind: "ambiguous", raids };
      }),
    );
  }

  const range = parseLocalDateRange(normalized);

  if (range !== null) {
    return withRaid(store => store.raidsBetween(range.from, range.to, false, "")).pipe(
      Effect.map(raids => {
        const open = raids.filter(raid => raid.status === "planned" && Date.parse(raid.starts_at) > instant.epochMilliseconds);

        if (open.length === 0) return { kind: "missing" };

        return open.length === 1 ? { kind: "selected", raids: open } : { kind: "ambiguous", raids: open };
      }),
    );
  }

  if (/^\d+$/u.test(normalized) || normalized === "both" || normalized === "wed" || normalized === "wednesday" || normalized === "sun" || normalized === "sunday") {
    return withRaid(store => store.resolveCommandRaids(normalized, now, GUILD_TIME_ZONE, "")).pipe(
      Effect.map(raids => raids.length === 0 ? { kind: "missing" } : { kind: "selected", raids }),
    );
  }

  return Effect.succeed({ kind: "missing" });
}

export const createRaid = (actor: Actor, input: CreateRaidInput): Effect.Effect<CreateRaidOutcome, D1Failed, RaidStore> => {
  if (!isValidCreateRaidInput(actor, input)) return Effect.succeed({ kind: "invalid" });

  return withRaid(store => store.createRaid(actor, input));
};

export const signup = (actor: Actor, input: SignupInput): Effect.Effect<SignupOutcome, D1Failed, RaidStore> => {
  if (!isValidSignupRoleAndState(input)) return Effect.succeed("role_mismatch");

  return withRaid(store => store.signup(actor, input));
};

export const withdrawSignup = (actor: Actor, raidId: number, now: string, cutoffAt: string, receipt?: LegacySignupReceiptWrite): Effect.Effect<SignupOutcome, D1Failed, RaidStore> =>
  withRaid(store => store.withdrawSignup(actor, raidId, now, cutoffAt, receipt));

export const declineRaid = (actor: Actor, raidId: number, now: string, cutoffAt: string, receipt?: LegacySignupReceiptWrite): Effect.Effect<SignupOutcome, D1Failed, RaidStore> =>
  withRaid(store => store.declineRaid(actor, raidId, now, cutoffAt, receipt));

export const readRoster = (
  actor: Actor,
  raidId: number,
  localDate: string,
): Effect.Effect<RaidRosterRecord | null, D1Failed, RaidStore> =>
  withRaid(store => store.readRoster(actor, raidId, localDate));

export const readDefaultRosterCandidates = (
  actor: Actor,
  raidId: number,
  localDate: string,
): Effect.Effect<readonly RaidDefaultCandidate[] | null, D1Failed, RaidStore> =>
  withRaid(store => store.readDefaultRosterCandidates(actor, raidId, localDate));

export const buildRosterProposal = (
  actor: Actor,
  input: BuildRosterInput,
): Effect.Effect<BuildRosterOutcome, D1Failed, RaidStore> => {
  if (!isValidBuildRosterInput(input)) return Effect.succeed({ kind: "invalid" });

  return withRaid(store => store.buildRosterProposal(actor, input));
};

export const createProposalAction = (actor: Actor, input: CreateActionInput): Effect.Effect<ActionOutcome, D1Failed, RaidStore> => {
  if (input.id.length === 0 || input.id.length > 100) return Effect.succeed("expired");

  return withRaid(store => store.createProposalAction(actor, input));
};

export const swapRosterProposal = (actor: Actor, input: SwapProposalInput): Effect.Effect<ProposalMutationOutcome, D1Failed, RaidStore> =>
  withRaid(store => store.swapRosterProposal(actor, input));

export const confirmRosterProposal = (actor: Actor, input: ConfirmProposalInput): Effect.Effect<ProposalMutationOutcome, D1Failed, RaidStore> =>
  withRaid(store => store.confirmRosterProposal(actor, input));

export const recordAttendance = (actor: Actor, input: AttendanceInput): Effect.Effect<AttendanceOutcome, D1Failed, RaidStore> => {
  if (!isAttendanceStatus(input.status)) return Effect.succeed("invalid_minutes");

  return withRaid(store => store.recordAttendance(actor, input));
};

export const readAttendance = (actor: Actor, raidId: number): Effect.Effect<readonly AttendanceRow[] | null, D1Failed, RaidStore> =>
  withRaid(store => store.readAttendance(actor, raidId));

export const readMemberAttendance = (actor: Actor, limit: number): Effect.Effect<MemberAttendanceRead, D1Failed, RaidStore> => {
  if (actor.member_id.trim().length === 0) {
    return Effect.fail(new D1Failed({ operation: "raid.readMemberAttendance", cause: new Error("actor must be identified") }));
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMBER_ATTENDANCE_LIMIT) {
    return Effect.fail(new D1Failed({ operation: "raid.readMemberAttendance", cause: new Error(`limit must be an integer between 1 and ${MAX_MEMBER_ATTENDANCE_LIMIT}`) }));
  }

  return withRaid(store => store.readMemberAttendance(actor, limit));
};

export const resolveCommandRaidContext = (
  channelId: string | null,
  now: string,
): Effect.Effect<RaidCommandRecord | null, D1Failed, RaidStore> =>
  withRaid(store => store.resolveCommandRaidContext(channelId, now));

export const cancelRaid = (actor: Actor, input: CancelRaidInput): Effect.Effect<CancelRaidOutcome, D1Failed, RaidStore> => {
  if (input.reason.trim().length === 0 || input.reason.length > 500) return Effect.succeed("not_cancellable");

  return withRaid(store => store.cancelRaid(actor, input));
};

export const isRosterProposalCardCurrent = (
  proposalId: string,
  revision: number,
  now: string,
): Effect.Effect<boolean, D1Failed, RaidStore> => {
  if (proposalId.length === 0 || !Number.isSafeInteger(revision) || revision < 0 || !Number.isFinite(Date.parse(now))) {
    return Effect.succeed(false);
  }

  return withRaid(store => store.isRosterProposalCardCurrent(proposalId, revision, now));
};

export const listPendingRosterProposalCardIntents = (
  now: string,
  limit: number,
  retryDelayMs: number,
): Effect.Effect<readonly PendingRosterProposalCardIntent[], D1Failed, RaidStore> => {
  if (retryCutoff(now, retryDelayMs) === null || !Number.isInteger(limit) || limit <= 0) return Effect.succeed([]);

  return withRaid(store => store.listPendingRosterProposalCardIntents(now, limit, retryDelayMs));
};

export const claimRosterProposalCardIntent = (
  proposalId: string,
  expectedAttempts: number,
  maxAttempts: number,
  now: string,
  retryDelayMs: number,
  expectedRevision = 0,
): Effect.Effect<boolean, D1Failed, RaidStore> => {
  if (proposalId.length === 0 || retryCutoff(now, retryDelayMs) === null
    || !Number.isInteger(expectedAttempts) || expectedAttempts < 0
    || !Number.isInteger(maxAttempts) || expectedAttempts >= maxAttempts
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return Effect.succeed(false);

  return withRaid(store => store.claimRosterProposalCardIntent(proposalId, expectedAttempts, maxAttempts, now, retryDelayMs, expectedRevision));
};

export const setRosterProposalCardIntentState = (
  proposalId: string,
  state: Exclude<RosterProposalCardIntentState, "pending">,
  now: string,
  expectedAttempts?: number,
  expectedRevision = 0,
): Effect.Effect<boolean, D1Failed, RaidStore> => {
  if (proposalId.length === 0 || !Number.isFinite(Date.parse(now))
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return Effect.succeed(false);

  return withRaid(store => store.setRosterProposalCardIntentState(proposalId, state, now, expectedAttempts, expectedRevision));
};

export const readRosterProposal = (proposalId: string): Effect.Effect<RaidRosterProposal | null, D1Failed, RaidStore> =>
  withRaid(store => store.readRosterProposal(proposalId));

export const readConfirmedProposalId = (raidId: number): Effect.Effect<string | null, D1Failed, RaidStore> =>
  withRaid(store => store.readConfirmedProposalId(raidId));

export const readConfirmedRoster = (raidId: number): Effect.Effect<RaidRosterProposal | null, D1Failed, RaidStore> =>
  Effect.gen(function* () {
    const id = yield* readConfirmedProposalId(raidId);

    return id === null ? null : yield* readRosterProposal(id);
  });

export const proposalAction = (
  actionId: string,
): Effect.Effect<{ readonly proposalId: string; readonly actorId: string; readonly action: "swap" | "confirm"; readonly consumed: boolean } | null, D1Failed, RaidStore> =>
  withRaid(store => store.proposalAction(actionId));

export const setSignupGroups = (raidId: number, assignments: readonly SignupGroup[], now?: string): Effect.Effect<SetSignupGroupsOutcome, D1Failed, RaidStore> => {
  const seen = new Set<string>();

  for (const entry of assignments) {
    if (entry.group !== null && (!Number.isInteger(entry.group) || entry.group < 1 || entry.group > RAID_GROUPS)) {
      return Effect.fail(new D1Failed({ operation: "raid.setSignupGroups", cause: new RangeError(`A raid group is 1 to ${RAID_GROUPS}, or null.`) }));
    }

    if (seen.has(entry.memberId)) {
      return Effect.fail(new D1Failed({ operation: "raid.setSignupGroups", cause: new RangeError("Name each member once.") }));
    }

    seen.add(entry.memberId);
  }

  if (assignments.length === 0) return Effect.succeed({ outcome: "unchanged", updated: 0 });

  return withRaid(store => store.setSignupGroups(raidId, assignments, now));
};
