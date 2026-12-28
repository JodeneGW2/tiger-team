import * as Effect from "effect/Effect";
import type { DiscordMessagePayload } from "@tiger/core/discord";
import type { RaidJobEnv } from "./raid-jobs.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";

const SYSTEM_ACTOR = { member_id: "raid-command" } as const;

type QueueEnv = Pick<RaidJobEnv, "JOBS" | "DISCORD_BOT_TOKEN">;

export type DirectMessageTarget =
  | { readonly jobId: string; readonly userId: string; readonly fallbackChannelId: string | null; readonly undelivered?: "keep" }
  | { readonly jobId: string; readonly userId: string; readonly fallbackChannelId: null; readonly undelivered: "retry" };

export const queueDirectMessage = (
  env: QueueEnv,
  target: DirectMessageTarget,
  message: DiscordMessagePayload,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> =>
  Effect.gen(function* () {
    const jobs = yield* JobsStore;

    if (target.undelivered === "retry") {
      const payload = JSON.stringify({ recipient_id: target.userId, message });
      const queued = yield* jobs.upsertRetryDirectMessage({ id: target.jobId, payload, now, recipientId: target.userId });

      if (queued) yield* tryD1("raid-post-queue.sendJob", () => env.JOBS.send({ id: target.jobId }));

      return;
    }

    const payload = target.fallbackChannelId === null ? { recipient_id: target.userId, message } : { recipient_id: target.userId, fallback_channel_id: target.fallbackChannelId, message };

    yield* queuePost(env, jobs, target.jobId, payload, now);
  });

export const queueChannelMessage = (
  env: QueueEnv,
  target: { readonly jobId: string; readonly channelId: string },
  message: DiscordMessagePayload,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> =>
  Effect.flatMap(JobsStore, jobs => queuePost(env, jobs, target.jobId, { channel_id: target.channelId, message }, now));

type Post = { message: DiscordMessagePayload } & ({ channel_id: string } | { recipient_id: string; fallback_channel_id?: string });

const queuePost = (env: QueueEnv, jobs: typeof JobsStore.Service, id: string, payload: Post, now: string) =>
  Effect.gen(function* () {
    if ((yield* jobs.get(SYSTEM_ACTOR, { id })) !== null) return;

    const created = yield* jobs.create(SYSTEM_ACTOR, { id, job_key: id, kind: "raid_command_post", payload: JSON.stringify(payload), now });

    if (created.job.state !== "done") yield* tryD1("raid-post-queue.sendJob", () => env.JOBS.send({ id: created.job.id }));
  });
