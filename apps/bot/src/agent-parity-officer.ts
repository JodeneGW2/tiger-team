import type { DiscordFetch } from "@tiger/core/discord";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { callKeyOf } from "./agent-parity-shared.ts";
import { plainName } from "./bot-log.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import {
  MemberCrew,
  MemberRank,
  openTrialReviewAction,
  setMemberCrewAction,
  setMemberRankAction,
  TrialReview,
  type MemberCrewJobs,
  type MemberRankJobs,
} from "./capabilities/officer-members.ts";
import { markBenchAction, OfficerBench } from "./capabilities/officer-records.ts";
import type { Call } from "./capabilities/tool-call.ts";
import { assignCrew, CREW_REFUSALS, crewMessage, type CrewEnv } from "./crew.ts";
import { isServingOfficer, readRankTarget, setRank } from "./domain/members.ts";
import { openTrialReview } from "./domain/review-commands.ts";
import { dutyCode, dutyLabel, rankLabel } from "./labels.ts";
import { BENCH_RECOUNTED, BENCH_REFUSALS, officerBenchOperations } from "./loot-records-commands.ts";
import { benchLine } from "./loot-records-ops.ts";
import type { BotOperation } from "./operation-layer.ts";
import { announceRankChange } from "./rank-change.ts";
import type { D1Failed } from "./stores/d1.ts";
import { GuildFactsStore } from "./stores/guild-facts-store.ts";

export const officerActions = [setMemberRankAction, setMemberCrewAction, openTrialReviewAction, markBenchAction] as const;

export type OfficerMembersEnv = Pick<RequestEnv, "JOBS" | "DISCORD_GUILD_ID" | "DISCORD_BOT_TOKEN" | "DISCORD_RANK_ROLE_IDS" | "DISCORD_GM_ROLE_ID">
  & Omit<CrewEnv, "DB">;

function officerCheck(requester: string) {
  return () => isServingOfficer(requester);
}

export function officerMembersAccess(
  env: OfficerMembersEnv,
  transport: DiscordFetch<BotOperation>,
  context: { readonly requester: string; readonly requestId: string; readonly channelId?: string | undefined; readonly now: string },
) {
  const { requester, requestId, now } = context;
  const actor = { member_id: requester };
  const officer = officerCheck(requester);

  const rankBase: Omit<MemberRankJobs, "callKey"> = {
    officer,
    setRank: input => setRank(actor, { ...input, now }),
    roster: {
      target: memberId => readRankTarget(memberId),
      caller: () => Effect.flatMap(GuildFactsStore, store => store.readCallerRank(requester)),
      main: memberId => Effect.flatMap(GuildFactsStore, store => store.readMainCharacter(memberId)),
    },
    labels: { rank: rankLabel, duty: dutyLabel, code: dutyCode, plain: plainName },
    announce: change => Effect.map(
      announceRankChange(env, transport, { ...change, actorId: requester, now }, "fail"),
      ({ roles, dm }) => ({ roles: roles === "updated", dm }),
    ),
  };

  const rank = (call: Call) => Context.make(MemberRank, { ...rankBase, callKey: callKeyOf(requestId, call) });

  const setCrew: MemberCrewJobs["setCrew"] = (memberId, crew, key) => Effect.map(assignCrew(env, transport, { actorId: requester, memberId, crew, key, now }), result => {
    if (result.kind === "refused") return { kind: "refused", text: CREW_REFUSALS[result.reason] } as const;

    return { kind: "set", member: plainName(result.name), roles: result.roles, text: crewMessage(result, crew) } as const;
  });

  const crew = (call: Call) => Context.make(MemberCrew, { officer, callKey: callKeyOf(requestId, call), setCrew });

  const trial = Context.make(TrialReview, {
    officer,
    openTrialReview: targetId => openTrialReview(actor, { targetId, now }),
  });

  return { rank, crew, trial };
}

export function officerRecordsAccess(
  context: { readonly requester: string; readonly requestId: string; readonly now: string },
) {
  const { requester, now } = context;
  const officer = officerCheck(requester);
  const benchOps = officerBenchOperations({ actorId: requester, now });

  const bench = Context.make(OfficerBench, {
    officer,
    ...benchOps,
    benchLine,
    refusals: BENCH_REFUSALS,
    recounted: BENCH_RECOUNTED,
  });

  return { bench };
}

export function officerMembersTools(
  env: RequestEnv,
  transport: DiscordFetch<BotOperation>,
  context: { readonly requester: string; readonly requestId: string; readonly channelId?: string | undefined; readonly now: string },
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, requestId, now } = context;
  const members = officerMembersAccess(env, transport, context);
  const records = officerRecordsAccess({ requester, requestId, now });

  return [
    chatTool(setMemberRankAction, call => members.rank(call)),
    chatTool(setMemberCrewAction, call => members.crew(call)),
    chatTool(openTrialReviewAction, members.trial),
    chatTool(markBenchAction, records.bench),
  ];
}
