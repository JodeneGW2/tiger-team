import * as Effect from "effect/Effect";
import { Temporal } from "@js-temporal/polyfill";
import { officersChannel } from "@tiger/core/discord";
import { rosterPostTime } from "./events-domain.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import type { queueChannelMessage } from "./raid-post-queue.ts";
import { rankRoleMap } from "./rank-role-sync.ts";
import { type D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { RosterCardStore } from "./stores/roster-card-store.ts";

type RosterChannels = { readonly DISCORD_CHIEF_OF_STAFF_CHANNEL_ID?: string; readonly DISCORD_OFFICERS_CHANNEL_ID?: string };

export function rosterChannel(env: RosterChannels): string | null {
  return env.DISCORD_CHIEF_OF_STAFF_CHANNEL_ID?.trim() || officersChannel(env);
}

type RosterReminderStores = JobsStore | RosterCardStore;

export const rosterReminderCurrent = (jobId: string, now: string): Effect.Effect<boolean, D1Failed, RosterCardStore> => {
  const [, raid, start, deadline] = jobId.split(":");

  if (!raid || !start || !deadline || Date.parse(now) >= Number(deadline)) return Effect.succeed(false);
  const startIso = new Date(Number(start)).toISOString();

  return Effect.flatMap(RosterCardStore, store => store.isRosterReminderCurrent(raid, startIso));
};

type ReminderEnv = Pick<RaidJobEnv, "JOBS" | "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID"> & RosterChannels & { readonly DISCORD_RANK_ROLE_IDS?: string };

export const runRosterReminders = (
  env: ReminderEnv,
  now: string,
  queue: typeof queueChannelMessage,
): Effect.Effect<void, D1Failed, RosterReminderStores> => {
  const channelId = officersChannel(env);
  const role = rankRoleMap(env)?.get("officer");

  if (!channelId || !role) return Effect.void;

  return Effect.gen(function* () {
    const cards = yield* RosterCardStore;
    const raids = yield* cards.listPendingRosterReminderRaids(now);

    for (const raid of raids) {
      const start = Temporal.Instant.from(raid.starts_at);
      const deadline = Temporal.Instant.fromEpochMilliseconds(rosterPostTime(raid.starts_at));

      if (Date.parse(now) < deadline.subtract({ hours: 12 }).epochMilliseconds || Date.parse(now) >= deadline.epochMilliseconds) continue;
      const jobId = `roster-reminder:${raid.id}:${start.epochMilliseconds}:${deadline.epochMilliseconds}`;
      const where = rosterChannel(env);

      yield* queue(env, { jobId, channelId }, {
        content: `<@&${role}> Please create or review the roster for raid ${raid.id} (<t:${Math.floor(start.epochMilliseconds / 1000)}:F>) in <#${where}>. Confirm it by <t:${Math.floor(deadline.epochMilliseconds / 1000)}:F>. Use \`/officer raid roster raid:${raid.id}\`.`,
        allowed_mentions: { parse: [], roles: [role] },
      }, now);
    }
  });
};
