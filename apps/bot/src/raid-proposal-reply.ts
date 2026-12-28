import type { DiscordFetch } from "@tiger/core/discord";
import { dieOnLeaseStop } from "./lease-stop.ts";
import * as Effect from "effect/Effect";
import { isServingOfficer } from "./domain/members.ts";
import { type D1Failed } from "./stores/d1.ts";
import { ChannelPostStore } from "./stores/channel-post-store.ts";
import { GuildFactsStore } from "./stores/guild-facts-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { ROSTER_PROPOSAL_CARD_JOB_PREFIX as CARD_JOB, type RaidRosterProposal } from "./stores/raid-store.ts";
import { RosterStore } from "./stores/roster-store.ts";
import { heldViewer, type HeldViewerEnv } from "./agent-parity-shared.ts";
import { raidLabel } from "./raid-label.ts";

const CARD_JOB_END = "raid-command:roster-proposal;";

export type ProposalReplyStatus = RaidRosterProposal["status"] | "expired";

export interface ProposalReply {
  readonly proposalId: string;
  readonly status: ProposalReplyStatus;
  readonly raid: { readonly id: number; readonly label: string; readonly size: number };
}

export interface ProposalReplyContext {
  readonly requester: string;
  readonly requestId: string;
  readonly now: string;
}

export type ProposalReplyStores = ChannelPostStore | GuildFactsStore | MembershipStore | RosterStore;

function repliedCard(context: ProposalReplyContext): Effect.Effect<{ readonly channel: string; readonly proposal: ProposalReply } | null, D1Failed, RosterStore> {
  return Effect.gen(function* () {
    const job = yield* Effect.flatMap(RosterStore, store => store.readRepliedProposalJob(context.requestId, context.requester, CARD_JOB, CARD_JOB_END));

    if (job === null) return null;

    const card = yield* Effect.flatMap(RosterStore, store => store.readProposalCardSummary(job.id.slice(CARD_JOB.length).split(":")[0] ?? ""));

    if (card === null) return null;
    const expired = card.status === "draft" && Date.parse(card.expires_at) <= Date.parse(context.now);

    return { channel: job.channel_id, proposal: { proposalId: card.id, status: expired ? "expired" : card.status, raid: { id: card.raid_id, label: raidLabel(card), size: card.size } } };
  });
}

export function readProposalReply<R>(env: HeldViewerEnv, transport: DiscordFetch<R>, context: ProposalReplyContext): Effect.Effect<ProposalReply | null, D1Failed, ProposalReplyStores | R> {
  return Effect.gen(function* () {
    const found = yield* repliedCard(context);

    if (found === null) return null;

    if (!(yield* isServingOfficer(context.requester))) return null;

    if ((yield* dieOnLeaseStop(heldViewer(env, context.requester, found.channel, transport))) !== context.requester) return null;

    return found.proposal;
  });
}

export function guardProposalReply(context: ProposalReplyContext, raidId: number): Effect.Effect<string | null, D1Failed, RosterStore> {
  return Effect.map(repliedCard(context), found => {
    if (found === null || found.proposal.raid.id === raidId) return null;
    const { raid } = found.proposal;

    return JSON.stringify({ error: `This message is a reply to the roster proposal of raid ${raid.id} (${raid.label}, ${raid.size} players). The call is for raid ${raidId}. Use raid ${raid.id}. For another raid, the officer must send a message that is not a reply to that proposal. Nothing was changed.` });
  });
}
