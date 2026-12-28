import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import { logBotEvent, memberLabel, plainName } from "./bot-log.ts";
import { rankLabel } from "./labels.ts";
import { rankChangeMessage } from "./rank-notice.ts";
import { syncRankRoles } from "./rank-role-sync.ts";
import { queueDirectMessage } from "./raid-post-queue.ts";
import { GuildFactsStore } from "./stores/guild-facts-store.ts";
import type { SettableRank } from "./stores/rank-policy.ts";

type RankChangeEnv = Parameters<typeof syncRankRoles>[0] & { readonly JOBS?: Parameters<typeof queueDirectMessage>[0]["JOBS"] | undefined };

export interface AppliedRankChange {
  readonly actorId: string;
  readonly memberId: string;
  readonly name: string;
  readonly rank: SettableRank;
  readonly duties: readonly string[];
  readonly dutyText: string;
  readonly key: string;
  readonly now: string;
}

export function announceRankChange<R>(env: RankChangeEnv, transport: DiscordFetch<R>, change: AppliedRankChange, logFailure: "warn" | "fail") {
  return Effect.gen(function* () {
    const roles = yield* Effect.flatMap(
      Effect.flatMap(GuildFactsStore, store => store.isFoundingMember(change.memberId)),
      founding => syncRankRoles(env, change.memberId, change.rank, transport, founding),
    ).pipe(
      Effect.map(updated => updated ? "updated" as const : "unmapped" as const),
      Effect.catchCause(() => Effect.succeed("rejected" as const)),
    );

    const log = Effect.flatMap(memberLabel(change.actorId), label => logBotEvent(
      `rank:${change.key}`,
      `${label} set ${plainName(change.name)} to ${rankLabel(change.rank)} (${change.dutyText}). Discord roles ${roles === "updated" ? "updated" : "not updated"}.`,
      change.now,
    ));

    yield* logFailure === "fail"
      ? log
      : log.pipe(Effect.catchCause(() => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "rank_log", outcome: "failed" }));
        })));

    const jobs = env.JOBS;

    const dm = jobs !== undefined && (yield* queueDirectMessage(
      { JOBS: jobs, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN },
      { jobId: `raid-command:rank:${change.memberId}:${change.key}`, userId: change.memberId, fallbackChannelId: null },
      { content: rankChangeMessage(change.rank, change.duties), allowed_mentions: { parse: [] } },
      change.now,
    ).pipe(Effect.as(true), Effect.catchCause(() => Effect.succeed(false))));

    return { roles, dm };
  });
}
