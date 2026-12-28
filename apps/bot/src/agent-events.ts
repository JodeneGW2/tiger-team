import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { loadEventActor, readEventError, type EventActionCause, type EventMemberEnv } from "./events-access.ts";
import { discordTime, eventZoneTime } from "./events-card.ts";
import { eventHeld, eventSignupOpen, type GuildEvent } from "./events-domain.ts";
import { isMemberRun } from "./capabilities/event-management.ts";
import { readEventPage } from "./events-page.ts";
import { runEventReschedule, type EventRescheduleEnv } from "./events-reschedule-action.ts";
import { eventSignupOperationId, runEventSignup, signupChoice, type EventSignupServicesEnv } from "./events-signup-action.ts";
import type { PrivacyClass } from "./agent-tool-registry.ts";
import { heldViewer } from "./agent-parity-shared.ts";
import { raidCancelService, type RaidCancelEnv } from "./agent-raid-cancel.ts";
import { raidSignupService } from "./agent-signups.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { RequestTime } from "./capabilities/contract.ts";
import { CallerRefused, ChangeRefused, JOIN_RUN_INVALID, RunBoard, RunCaller, RunChanges, RunRequest, RunRules, type Rules, type Run, type RunJoin, type RunMove, type RunTarget } from "./capabilities/events.ts";
import { guildRunsAction, joinRunAction, rescheduleRunAction, editRunAction, cancelRunAction, deleteRunAction, publishRunAction, cancelRaidSeriesAction, createRunAction } from "./capabilities/event-actions.ts";
import { RaidCancel } from "./capabilities/raid-cancel.ts";
import { RaidSignup } from "./capabilities/signups.ts";
import { callIdOrNew } from "./capabilities/tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { cancelGuildSeries, createGuildRun, deleteGuildRun, editGuildRun, publishGuildRun } from "./events.ts";
import { cancelGuildRun } from "./events-runs.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { BotOperation } from "./operation-layer.ts";

type RunToolsEnv = RaidCancelEnv;

const UNAVAILABLE = new CallerRefused({ reason: "unavailable", message: null });

const INVALID_RESCHEDULE = "Give eventId and version from guild_runs, date YYYY-MM-DD and time HH:MM.";

type Refused = { readonly error: string; readonly status: number };

const known = (event: GuildEvent, now: string): Run => ({ event, held: eventHeld(event), signupOpen: eventSignupOpen(event, now) });

function dieWithActionCause(cause: EventActionCause | undefined, message: string): Effect.Effect<never> {
  if (cause === undefined) return Effect.die(new Error(message));

  if (cause instanceof Error) return Effect.die(cause);

  if (cause.kind === "store") return Effect.die(cause.error);

  return Effect.die(cause.cause);
}

function memberOf(env: EventMemberEnv, transport: DiscordFetch<BotOperation>, requester: string) {
  return loadEventActor(env, transport, requester).pipe(Effect.flatMap(actor => actor instanceof Response
    ? Effect.promise(() => readEventError(actor)).pipe(Effect.flatMap(message => Effect.fail(new CallerRefused({ reason: "membership", message }))))
    : Effect.succeed(actor)));
}

function joinViaCapability(
  env: EventSignupServicesEnv,
  transport: DiscordFetch<BotOperation>,
  context: { readonly requester: string; readonly requestId: string },
  job: { readonly eventId: string; readonly choice: string | null | undefined; readonly now: string; readonly callId: string | undefined },
): Effect.Effect<RunJoin, ChangeRefused | D1Failed, BotOperation> {
  const resolvedCallId = callIdOrNew(job.callId);

  return Effect.promise(() => eventSignupOperationId("join_run", context.requestId, resolvedCallId)).pipe(
    Effect.flatMap(operationId => runEventSignup(env, transport, {
      memberId: context.requester,
      eventId: job.eventId,
      choice: signupChoice(job.choice),
      operationId,
      source: "chat",
      now: job.now,
    })),
    Effect.flatMap(result => Match.value(result).pipe(
    Match.discriminatorsExhaustive("kind")({
      applied: current => Effect.succeed({ actor: current.actor, run: known(current.event, job.now), outcome: current.outcome, signup: current.signup }),
      invalid: () => Effect.fail(new ChangeRefused({ message: JOIN_RUN_INVALID, status: 400 })),
      refused: current => Effect.fail(new ChangeRefused({ message: current.decision.message, status: current.decision.status })),
      unavailable_evidence: current => Effect.fail(new ChangeRefused({ message: current.decision.message, status: 503 })),
      unknown_commit: current => dieWithActionCause(current.cause, current.decision.message),
    }),
  )));
}

function rescheduleViaCapability(
  env: EventRescheduleEnv,
  transport: DiscordFetch<BotOperation>,
  job: RunTarget & { readonly move: RunMove },
): Effect.Effect<Run, ChangeRefused | D1Failed, BotOperation> {
  return runEventReschedule(env, transport, {
    memberId: job.actor.memberId,
    verifiedMember: job.actor,
    eventId: job.eventId,
    version: job.version,
    date: job.move.date,
    time: job.move.time,
    timeZone: job.move.timeZone,
    durationMinutes: job.move.durationMinutes,
    source: "chat",
    now: job.now,
  }).pipe(Effect.flatMap(result => Match.value(result).pipe(
    Match.discriminatorsExhaustive("kind")({
      applied: current => Effect.succeed(known(current.event, job.now)),
      invalid: () => Effect.fail(new ChangeRefused({ message: INVALID_RESCHEDULE, status: 400 })),
      refused: current => Effect.fail(new ChangeRefused({ message: current.decision.message, status: current.decision.status })),
      unavailable_evidence: current => Effect.fail(new ChangeRefused({ message: current.decision.message, status: 503 })),
      unknown_commit: current => dieWithActionCause(current.cause, current.decision.message),
    }),
  )));
}

const rules: Rules = { discordTime, zoneTime: eventZoneTime, memberRun: isMemberRun };

interface EventToolsContext {
  readonly requester: string;
  readonly now: string;
  readonly requestId: string;
  readonly channelId?: string | undefined;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

function services(env: RunToolsEnv, transport: DiscordFetch<BotOperation>, context: EventToolsContext) {
  const cancelService = raidCancelService(env, transport, context);
  const signupService = raidSignupService(env, transport, context);
  const secret = env.FORM_SECRET;
  const objects = env.EVENT_OBJECT;

  const settled = <T extends object>(program: Effect.Effect<T | Refused, D1Failed, BotOperation>): Effect.Effect<T, ChangeRefused | D1Failed, BotOperation> =>
    program.pipe(Effect.flatMap(result => "error" in result ? Effect.fail(new ChangeRefused({ message: result.error, status: result.status })) : Effect.succeed(result)));

  const taintRun = (run: Run): Run => {
    if (run.held || run.event.status === "draft") context.onPrivacy?.("officer");

    return run;
  };

  const savedRun = (program: Effect.Effect<{ readonly event: GuildEvent } | Refused, D1Failed, BotOperation>, now: string) =>
    settled(program).pipe(Effect.map(({ event }) => taintRun(known(event, now))));

  const request = Context.make(RequestTime, { now: context.now }).pipe(
    Context.add(RunRequest, { requestId: context.requestId, optionalRaidsChannelId: env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID }),
    Context.add(RunRules, rules),
    Context.add(RaidCancel, cancelService),
    Context.add(RaidSignup, signupService),
  );

  const join = (job: { readonly eventId: string; readonly choice: string | null | undefined; readonly now: string; readonly callId: string | undefined }) => (
    joinViaCapability(env, transport, context, job)
  );

  if (secret === undefined || secret === "" || objects === undefined) {
    const absent = Effect.die(new Error("A stage without events has no run jobs."));

    return request.pipe(Context.add(RunCaller, { actor: Effect.fail(UNAVAILABLE) }), Context.add(RunBoard, { page: () => absent, memberChannel: absent }), Context.add(RunChanges, {
      reschedule: () => absent, edit: () => absent, cancel: () => absent, cancelSeries: () => absent, publish: () => absent, remove: () => absent, join, create: () => absent,
    }));
  }

  const access: EventMemberEnv = { ...env, FORM_SECRET: secret };
  let isMemberChannel: boolean | undefined;

  const readMemberChannel = () => isMemberChannel !== undefined
    ? Effect.succeed(isMemberChannel)
    : (context.channelId === undefined
      ? Effect.succeed(false)
      : Effect.map(heldViewer(env, context.requester, context.channelId, transport), viewer => viewer === "")
    ).pipe(Effect.tap(value => Effect.sync(() => { isMemberChannel = value; })));

  return request.pipe(
    Context.add(RunCaller, { actor: memberOf(access, transport, context.requester) }),
    Context.add(RunBoard, {
      page: ({ actor, period, at }) => Effect.map(readEventPage(access, transport, actor, objects, { period, at, after: null }), page => {
        const runs = page.events.map(event => known(event, at));

        if (actor.canManage && isMemberChannel !== true && (period === "drafts" || period === "scheduled" || runs.some(run => run.held || run.event.status === "draft"))) {
          context.onPrivacy?.("officer");
        }

        return { runs, more: page.nextCursor !== null };
      }),
      memberChannel: readMemberChannel(),
    }),
    Context.add(RunChanges, {
      reschedule: job => Effect.map(rescheduleViaCapability({ ...access, EVENT_OBJECT: objects }, transport, job), taintRun),
      edit: ({ actor, eventId, version, details, now }) => savedRun(editGuildRun(access, objects, transport, actor, eventId, details, version, now), now),
      cancel: ({ actor, eventId, version, now }) => savedRun(cancelGuildRun(access, objects, transport, actor, eventId, version, now), now),
      cancelSeries: ({ actor, eventId, now }) => savedRun(cancelGuildSeries(access, objects, transport, actor, eventId, now), now),
      publish: ({ actor, eventId, version, now }) => savedRun(publishGuildRun(access, objects, transport, actor, eventId, version, now), now),
      remove: ({ actor, eventId, version, now }) => savedRun(deleteGuildRun(access, objects, transport, actor, eventId, version), now),
      join,
      create: ({ actor, draft, key, now }) => savedRun(createGuildRun({ ...access, EVENT_OBJECT: objects }, transport, actor, draft, key, now, "chat"), now),
    }),
  );
}

export function eventTools(env: RunToolsEnv, transport: DiscordFetch<BotOperation>, context: EventToolsContext): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const base = services(env, transport, context);

  return [
    chatTool(guildRunsAction, base),
    chatTool(joinRunAction, call => Context.add(base, RunRequest, {
      requestId: context.requestId,
      callId: call?.id,
      optionalRaidsChannelId: env.DISCORD_OPTIONAL_RAIDS_CHANNEL_ID,
    })),
    chatTool(rescheduleRunAction, base),
    chatTool(editRunAction, base),
    chatTool(cancelRunAction, base),
    chatTool(deleteRunAction, base),
    chatTool(publishRunAction, base),
    chatTool(cancelRaidSeriesAction, base),
    chatTool(createRunAction, base),
  ];
}
