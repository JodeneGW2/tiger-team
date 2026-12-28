import type { DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import type { WithdrawSource } from "./raid-signup-evidence.ts";
import { eventChannels, loadEventActor, type EventActionCause, type EventActor, type EventChannel, type EventMemberEnv } from "./events-access.ts";
import { canManageRun } from "./capabilities/event-management.ts";
import { eventVisibleTo, type EventAttendee, type EventChange, type GuildEvent } from "./events-domain.ts";
import { runEventCancel, type EventCancelActionOutcome, type EventCancelActionRequest, type EventCancelEnv } from "./events-cancel-action.ts";
import { syncRaidRecord } from "./events-raid-record.ts";
import type { EditOperation } from "./capabilities/event-edit-receipt.ts";
import type { EventEditChange } from "./events-store.ts";
import type { EventNamespace } from "./events-object.ts";
import type { EventSignupChange, SignupCallOptions, SignupOperation, SignupReceipt } from "./events-signup-owner.ts";
import { D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";
import { canSignUpRank } from "./stores/raid-store.ts";

export type RunCreateEnv = EventMemberEnv & { readonly EVENT_OBJECT?: EventNamespace };

export const RAID_OFFICER_ONLY = "Only a current officer can manage raid events.";

const failRun = (operation: string, cause: unknown): D1Failed =>
  cause instanceof D1Failed ? cause : new D1Failed({ operation: `events-runs.${operation}`, cause });

function failRunAction(operation: string, cause: EventActionCause | undefined, message: string): D1Failed {
  if (cause === undefined) return failRun(operation, new Error(message));

  if (cause instanceof Error) return failRun(operation, cause);

  if (cause.kind === "store") return cause.error;

  return failRun(operation, cause.cause);
}

const tryRunPromise = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  Effect.tryPromise({ try: run, catch: cause => failRun(operation, cause) });

export const accessible = <R>(event: GuildEvent, env: EventMemberEnv, transport: DiscordFetch<R>, actor: EventActor): Effect.Effect<boolean, Error, R> =>
  eventVisibleTo(event, actor.canManage)
    ? Effect.map(eventChannels(env, transport, actor), channels => channels.some(channel => channel.id === event.channelId))
    : Effect.succeed(false);

type ManagedRun = { readonly stub: ReturnType<EventNamespace["getByName"]>; readonly event: GuildEvent; readonly channel: EventChannel };

type ManagedRunResult = ManagedRun | { readonly error: string; readonly status: 403 | 404 };

interface ManagedRunOptions {
  readonly forRemoval?: boolean;
  readonly postsNow?: boolean;
  readonly onRead?: () => void;
}

export const managedRun = <R>(env: EventMemberEnv, objects: EventNamespace, transport: DiscordFetch<R>, actor: EventActor, id: string, options: ManagedRunOptions = {}): Effect.Effect<ManagedRunResult, Error, R> =>
  Effect.gen(function* () {
    const stub = yield* Effect.try({ try: () => objects.getByName(id), catch: toError });
    const event = yield* Effect.tryPromise({ try: () => stub.read(options.forRemoval ?? false), catch: toError });
    options.onRead?.();

    return yield* checkManagedRun(env, transport, actor, stub, event, options.postsNow);
  });

const checkManagedRun = <R>(env: EventMemberEnv, transport: DiscordFetch<R>, actor: EventActor, stub: ManagedRun["stub"], event: GuildEvent | null, postsNow = false): Effect.Effect<ManagedRunResult, Error, R> =>
  Effect.gen(function* () {
    if (event === null || !(yield* accessible(event, env, transport, actor))) return { error: "Event not found.", status: 404 };

    if (!canManageRun(actor, event)) return {
      error: event.kind === "raid" && !event.unofficial ? RAID_OFFICER_ONLY : event.kind === "general" ? "Only a current officer can change this event." : "Only the run organizer or a current officer can change this run.", status: 403,
    };

    const channel = (yield* eventChannels(env, transport, actor, actor.canManage ? "manage" : "organize", postsNow || event.cardPosted === true)).find(item => item.id === event.channelId);

    return channel === undefined ? { error: "You cannot manage this event channel.", status: 403 } : { stub, event, channel };
  });

export interface VerifiedEvent extends ManagedRun {
  readonly actor: EventActor;
}

export interface AuthorizedEditTarget extends VerifiedEvent {
  readonly access: EventMemberEnv;
}

export const checkEditReplay = <R>(current: AuthorizedEditTarget, transport: DiscordFetch<R>, result: EventEditChange): Effect.Effect<EventEditChange, Error, R> => {
  if ("error" in result || result.replayed !== true) return Effect.succeed(result);
  const { event } = result;
  const prior = current.event;

  if (event.channelId === prior.channelId && event.cardPosted === prior.cardPosted
    && eventVisibleTo(event, current.actor.canManage) && canManageRun(current.actor, event)) return Effect.succeed(result);

  return Effect.map(checkManagedRun(current.access, transport, current.actor, current.stub, event), checked => "error" in checked ? checked : result);
};

export const peekRunEdit = <R>(current: AuthorizedEditTarget, transport: DiscordFetch<R>, operation: EditOperation, requireReceiptLookup = false): Effect.Effect<EventEditChange | null, Error, R> =>
  Effect.gen(function* () {
    const { stub, actor, event } = current;
    const peek = stub.peekEditOperation;

    if (peek === undefined) {
      if (requireReceiptLookup) return yield* Effect.fail(new Error("The event owner cannot check the receipt."));

      return null;
    }

    const saved = yield* Effect.tryPromise({ try: () => peek.call(stub, event.id, { memberId: actor.memberId, id: operation.id, digest: operation.digest }), catch: toError });

    return saved === null ? null : yield* checkEditReplay(current, transport, saved);
  });

const INVALID_CANCEL = "Give eventId and version from guild_runs.";

function toEventCancelChange(result: EventCancelActionOutcome): Effect.Effect<EventChange, D1Failed> {
  return Match.value(result).pipe(
    Match.withReturnType<Effect.Effect<EventChange, D1Failed>>(),
    Match.discriminator("kind")("unavailable_evidence", "unknown_commit", current =>
      Effect.fail(failRunAction("cancel", current.cause, current.decision.message))),
    Match.discriminatorsExhaustive("kind")({
      applied: current => Effect.succeed({ event: current.event }),
      invalid: () => Effect.succeed({ error: INVALID_CANCEL, status: 400 }),
      refused: current => Effect.succeed({ error: current.decision.message, status: current.decision.status === 401 ? 403 : current.decision.status }),
    }),
  );
}

function executeEventCancel<R>(env: EventCancelEnv, transport: DiscordFetch<R>, request: EventCancelActionRequest): Effect.Effect<EventChange, D1Failed, EventAccessStore | R> {
  return Effect.flatMap(runEventCancel(env, transport, request, managedRun), toEventCancelChange);
}

export function cancelGuildRun<R>(env: EventMemberEnv, objects: EventNamespace, transport: DiscordFetch<R>, actor: EventActor, id: string, expectedVersion: number, now: string, source: "chat" | "addon" = "chat"): Effect.Effect<EventChange, D1Failed, EventAccessStore | R> {
  return executeEventCancel({ ...env, EVENT_OBJECT: objects }, transport, {
    memberId: actor.memberId,
    verifiedMember: actor,
    eventId: id,
    version: expectedVersion,
    source,
    now,
  });
}

export type EventJoin = {
  readonly event: GuildEvent;
  readonly previous: EventAttendee | undefined;
  readonly released: boolean;
  readonly receipt?: SignupReceipt | undefined;
  readonly replayed?: boolean | undefined;
  readonly decisionSeq?: number | undefined;
} | Extract<EventSignupChange, { readonly error: string }>;

export const RAID_RANK_REFUSAL = "Only raid ranks can sign up for this raid.";

export function raidSignupRefusal(event: GuildEvent, memberId: string): Effect.Effect<{ readonly error: string; readonly status: 403 } | null, D1Failed, EventAccessStore> {
  if (event.kind !== "raid" || event.unofficial) return Effect.succeed(null);

  return Effect.map(
    Effect.flatMap(EventAccessStore, store => store.readActiveMemberRank(memberId)),
    rank => rank !== null && canSignUpRank(rank, event.optional === true) ? null : { error: RAID_RANK_REFUSAL, status: 403 },
  );
}

export function signupOption(event: GuildEvent, choice: string | undefined): { readonly optionId: string } | { readonly error: string; readonly status: 400 } {
  if (choice === undefined && event.options.length === 1 && event.options[0]) return { optionId: event.options[0].id };
  const wanted = (choice ?? "").trim().toLowerCase();
  const found = event.options.find(option => option.id.toLowerCase() === wanted || option.label.toLowerCase() === wanted);

  return found === undefined ? { error: `Choose one of these options: ${event.options.map(option => option.label).join(", ")}.`, status: 400 } : { optionId: found.id };
}

function toEventJoin(actor: EventActor, event: GuildEvent, withdrawing: boolean, result: EventSignupChange): EventJoin {
  if (!("event" in result)) return result;
  const prior = event.attendees.find(attendee => attendee.memberId === actor.memberId);
  const receipt = result.receipt?.outcome === "applied" ? result.receipt : undefined;

  const previous = receipt === undefined
    ? prior
    : receipt.previous === null
      ? undefined
      : { ...receipt.previous, memberId: actor.memberId, displayName: prior?.displayName ?? actor.displayName };

  const withdrawalOutcome = withdrawing ? result.withdrawalOutcome ?? receipt?.withdrawalOutcome : undefined;

  if (withdrawalOutcome === "pending" && previous === undefined) {
    throw new Error("The raid withdrawal could not be finished yet.");
  }

  const released = withdrawing && (
    withdrawalOutcome === "released"
    || (withdrawalOutcome === undefined || withdrawalOutcome === "pending") && previous !== undefined
  );

  if (result.receipt === undefined && result.replayed === undefined) {
    return result.decisionSeq === undefined
      ? { event: result.event, previous, released }
      : { event: result.event, previous, released, decisionSeq: result.decisionSeq };
  }

  return { event: result.event, previous, released, receipt: result.receipt, replayed: result.replayed };
}

export async function applyEventSignup(_env: EventMemberEnv, stub: ReturnType<EventNamespace["getByName"]>, actor: EventActor, event: GuildEvent, optionId: string | null, now: string, source?: WithdrawSource, operation?: SignupOperation, character?: SignupCallOptions["character"]): Promise<EventJoin> {
  const withdrawalSource = optionId === null ? source : undefined;
  let callOptions: SignupCallOptions | undefined;

  if (operation !== undefined && withdrawalSource !== undefined) callOptions = { operation, source: withdrawalSource };
  else if (operation !== undefined) callOptions = character === undefined ? { operation } : { operation, character };
  else if (withdrawalSource !== undefined) callOptions = { source: withdrawalSource };

  const result = callOptions === undefined
    ? await stub.signup(actor.memberId, actor.displayName, optionId, now, actor.roles)
    : await stub.signup(actor.memberId, actor.displayName, optionId, now, actor.roles, undefined, callOptions);

  return toEventJoin(actor, event, optionId === null, result);
}

export function syncRaidMemberSignup(event: GuildEvent, memberId: string, now: string, decisionSeq: number | null): Effect.Effect<void, D1Failed, EventRaidStore> {
  return Effect.asVoid(syncRaidRecord(event, now, undefined, {
    onlyWithdrawalFor: memberId,
    chose: id => (id === memberId ? "1" : null),
    decisionSeq: id => (id === memberId ? decisionSeq : null),
    snapshotSeq: decisionSeq,
  }));
}

export function changeRaidEventSignup<R>(env: RunCreateEnv, transport: DiscordFetch<R>, eventId: string, memberId: string, role: "tank" | "healer" | "dps" | null, now: string): Effect.Effect<EventJoin, D1Failed, EventAccessStore | EventRaidStore | R> {
  const objects = env.EVENT_OBJECT;

  if (objects === undefined) return Effect.succeed({ error: "Events are not available yet.", status: 404 });

  return Effect.gen(function* () {
    const actor = yield* loadEventActor(env, transport, memberId);

    if (actor instanceof Response) return { error: "Guild membership could not be checked.", status: 403 };
    const stub = objects.getByName(eventId);
    const event = yield* tryRunPromise("readEvent", () => stub.read());

    if (event === null || !(yield* accessible(event, env, transport, actor).pipe(Effect.mapError(cause => failRun("accessible", cause))))) return { error: "Event not found.", status: 404 };
    const option = role === null ? { optionId: null } : signupOption(event, role);

    if ("error" in option) return option;

    if (option.optionId !== null) {
      const refusal = yield* raidSignupRefusal(event, memberId);

      if (refusal !== null) return refusal;
    }

    const result = yield* tryRunPromise("applyEventSignup", () => applyEventSignup(env, stub, actor, event, option.optionId, now));

    if ("event" in result) yield* syncRaidMemberSignup(result.event, memberId, now, result.decisionSeq ?? null);

    return result;
  });
}

export function cancelRaidEvent<R>(env: RunCreateEnv, transport: DiscordFetch<R>, eventId: string, memberId: string, now: string, checkedVersion?: number): Effect.Effect<EventChange, D1Failed, EventAccessStore | R> {
  const objects = env.EVENT_OBJECT;

  if (objects === undefined) return Effect.succeed({ error: "Events are not available yet.", status: 404 });

  return Effect.gen(function* () {
    const actor = yield* loadEventActor(env, transport, memberId);

    if (actor instanceof Response) return { error: "Guild membership could not be checked.", status: 403 };
    const version = checkedVersion ?? (yield* tryRunPromise("readEvent", () => objects.getByName(eventId).read()))?.version;

    if (version === undefined) return { error: "Event not found.", status: 404 };

    return yield* executeEventCancel(env, transport, {
      memberId: actor.memberId,
      verifiedMember: actor,
      eventId,
      version,
      source: "raid_event",
      now,
    });
  });
}
