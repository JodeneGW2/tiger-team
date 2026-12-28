import type { BotOperation } from "./operation-layer.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import { isServingOfficer } from "./domain/members.ts";
import { raidIsHeld, readRaid } from "./domain/raid-commands.ts";
import type { PrivacyClass } from "./agent-tool-registry.ts";
import { heldViewer, pickRaid, type HeldViewerEnv } from "./agent-parity-shared.ts";
import { isOfficialRaid, raidCancelNoticeJobId, type RaidCancel } from "./capabilities/raid-cancel.ts";
import { OFFICERS_ONLY } from "./capabilities/raid-common.ts";
import { loadEventActor, readEventError, type EventMemberEnv } from "./events-access.ts";
import { eventHeld } from "./events-domain.ts";
import type { EventNamespace } from "./events-object.ts";
import { syncRaidRecord } from "./events-raid-record.ts";
import { managedRun } from "./events-runs.ts";
import { cancelRaidEverywhere } from "./raid-commands.ts";
import { raidLabel } from "./raid-label.ts";
import { queueChannelMessage } from "./raid-post-queue.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { RaidViewStore } from "./stores/raid-view-store.ts";
import { discordFailed } from "./discord-calls.ts";

export type RaidCancelEnv = Omit<EventMemberEnv, "FORM_SECRET">
  & Partial<Pick<EventMemberEnv, "FORM_SECRET">>
  & {
    readonly EVENT_OBJECT?: EventNamespace;
    readonly DISCORD_RAID_CHANNEL_ID?: string | undefined;
    readonly JOBS?: RaidJobEnv["JOBS"] | undefined;
  }
  & HeldViewerEnv;

interface RaidCancelContext {
  readonly requester: string;
  readonly channelId?: string | undefined;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

function raidIdByEventId(eventId: string): Effect.Effect<number | null, D1Failed, RaidViewStore> {
  return Effect.flatMap(RaidViewStore, store => store.readRaidIdByEventId(eventId));
}

function missingNoticeReason(raidId: number, now: string): Effect.Effect<string | undefined, D1Failed, RaidStore | RaidViewStore> {
  return Effect.gen(function* () {
    const record = yield* readRaid(raidId);

    if (record === null || record.status !== "cancelled" || record.cancelled_by === null || record.cancelled_by.trim() === "") return undefined;
    const reason = record.cancel_reason?.trim() ?? "";

    if (reason === "" || (yield* raidIsHeld(raidId))) return undefined;
    const startsAt = Date.parse(record.starts_at);
    const nowMs = Date.parse(now);

    if (!Number.isFinite(startsAt) || !Number.isFinite(nowMs) || startsAt <= nowMs) return undefined;
    const jobId = raidCancelNoticeJobId(raidId);
    const existing = yield* Effect.flatMap(RaidViewStore, store => store.hasCancelNoticeJob(jobId));

    return existing ? undefined : reason;
  });
}

export function raidCancelService(
  env: RaidCancelEnv,
  transport: DiscordFetch<BotOperation>,
  context: RaidCancelContext
): RaidCancel["Service"] {
  const { requester, channelId } = context;
  const secret = env.FORM_SECRET;
  const objects = env.EVENT_OBJECT;
  const viewer = () => heldViewer(env, requester, channelId, transport);

  const noticeTarget = () => {
    const targetChannel = env.DISCORD_RAID_CHANNEL_ID;
    const jobs = env.JOBS;

    return targetChannel !== undefined && targetChannel !== "" && jobs !== undefined ? { channelId: targetChannel, jobs } : null;
  };

  function cancel(raidId: number, reason: string, now: string) {
    return Effect.gen(function* () {
      const result = yield* cancelRaidEverywhere(env, transport, raidId, requester, reason, now);

      if ("error" in result || result.outcome !== "already_cancelled" || noticeTarget() === null) return result;
      const missing = yield* missingNoticeReason(raidId, now);

      return missing === undefined ? result : { ...result, missingNoticeReason: missing };
    });
  }

  const absent = Effect.die(new Error("A stage without events has no run jobs."));

  const eventOps: Pick<RaidCancel["Service"], "inspectEvent" | "recordEventCancel"> = secret === undefined || secret === "" || objects === undefined
    ? { inspectEvent: () => absent, recordEventCancel: () => absent }
    : (() => {
      const access: EventMemberEnv = { ...env, FORM_SECRET: secret };

      return {
        inspectEvent: ({ actor, eventId }) => Effect.gen(function* () {
          const managed = yield* managedRun(access, objects, transport, actor, eventId).pipe(discordFailed("agent-raid-cancel.managedRun"));

          if ("error" in managed) return { kind: "refused" as const, message: managed.error, status: managed.status };
          const { event } = managed;

          if (!isOfficialRaid(event)) return { kind: "non_official" as const };
          const existingId = yield* raidIdByEventId(event.id);
          const held = eventHeld(event) || (existingId !== null && (yield* raidIsHeld(existingId)));

          if (held && (yield* viewer()) === "") return { kind: "refused" as const, message: "Event not found.", status: 404 };

          return { kind: "official_raid" as const, version: event.version, status: event.status, startsAt: event.startsAt, held };
        }),
        recordEventCancel: ({ eventId, reason, now }) => Effect.gen(function* () {
          let raidId = yield* raidIdByEventId(eventId);

          if (raidId === null) {
            const stub = objects.getByName(eventId);
            const current = yield* tryD1("agent-raid-cancel.readEvent", () => stub.read());

            if (current !== null) {
              yield* syncRaidRecord(current, now);
              raidId = yield* raidIdByEventId(eventId);
            }
          }

          if (raidId === null) return { kind: "missing" as const };
          const record = yield* readRaid(raidId);

          if (record === null) return { kind: "missing" as const };
          const result = yield* cancel(raidId, reason, now);

          if ("error" in result) return { kind: "error" as const, message: result.error };

          return { kind: "recorded" as const, raid: { id: record.id, label: raidLabel(record) }, ...result };
        }),
      };
    })();

  return {
    authorizeOfficer: () => Effect.gen(function* () {
      if (!(yield* isServingOfficer(requester))) return OFFICERS_ONLY.error;

      if (secret === undefined || secret === "") return null;
      const actor = yield* loadEventActor({ ...env, FORM_SECRET: secret }, transport, requester);

      if (actor instanceof Response) return `${yield* tryD1("agent-raid-cancel.readMembershipError", () => readEventError(actor))} Nothing was changed.`;

      return actor.canManage ? null : OFFICERS_ONLY.error;
    }),
    isServingOfficer: () => isServingOfficer(requester),
    raid: (id, now) => Effect.flatMap(
      viewer(),
      currentViewer => Effect.map(pickRaid(now, id, "next", currentViewer), found => found === null ? null : { id: found.id, label: raidLabel(found) }),
    ),
    isHeld: raidId => Effect.tap(raidIsHeld(raidId), held => Effect.sync(() => {
      if (held) context.onPrivacy?.("officer");
    })),
    cancel: (raidId, reason, now) => cancel(raidId, reason, now),
    ...eventOps,
    postNotice: (notice, now) => {
      const target = noticeTarget();

      if (target === null) return Effect.succeed(false);

      return Effect.as(queueChannelMessage(
        { JOBS: target.jobs, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN },
        { jobId: notice.jobId, channelId: target.channelId },
        { embeds: [{ title: notice.title, description: notice.description }], allowed_mentions: { parse: [] } },
        now,
      ), true);
    },
  };
}

