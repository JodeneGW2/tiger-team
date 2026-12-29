import type { DiscordFetch } from "@tiger/core/discord";
import type { BotOperation } from "./operation-layer.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { readRoster, resolveCommandRaids } from "./domain/raid-commands.ts";
import { isServingOfficer } from "./domain/members.ts";
import type { D1Failed } from "./stores/d1.ts";
import { MemberKeyStore } from "./stores/member-key-store.ts";
import { PlannerStore } from "./stores/planner-store.ts";
import { talentLine, TalentStore } from "./stores/talent-store.ts";
import { levelNumber, levelsObservedAt } from "./agent-attendance-history.ts";
import type { PrivacyClass } from "./agent-tool-registry.ts";
import { heldViewer, type HeldViewerEnv } from "./agent-parity-shared.ts";
import { characterReadToken } from "./character-read-token.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import { gameNames } from "@tiger/core/game-name";
import { pendingProposal, proposalView } from "./raid-proposal-edit.ts";
import { readSignupChanges } from "./raid-signup-evidence.ts";
import { findMember, KnowledgePages, MemberDirectory, myCharacters, mySignups, OwnCharacters, OwnSignups, PlannerCaller, RaidRosters, RaidSchedule, raidRoster, raidSchedule, searchKnowledge, type DirectoryEntry, type PlannerServices } from "./capabilities/planner.ts";
import type { OwnCharacter } from "./capabilities/planner-contracts.ts";
import { plannerTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { RequestTime } from "./capabilities/contract.ts";

export function searchTerms(query: string): string {
  return (query.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 12).map(word => `"${word}"`).join(" OR ") || '""';
}

type PlannerServicesEnv = Pick<DiscordAdminEnv, "FORM_SECRET"> & HeldViewerEnv;

interface PlannerContext {
  readonly transport: DiscordFetch<BotOperation>;
  readonly requestId?: string | undefined;
  readonly requesterId?: string | undefined;
  readonly channelId?: string | undefined;
  readonly now?: string | undefined;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

function plannerServices(env: PlannerServicesEnv, context: PlannerContext): Context.Context<PlannerServices> {
  const requester = context.requesterId ?? "";
  const viewerEffect = context.channelId === undefined ? Effect.succeed("") : heldViewer(env, requester, context.channelId, context.transport);

  const caller = {
    isActiveMember: context.requesterId !== undefined && context.requesterId !== "" ? Effect.flatMap(PlannerStore, store => store.isActiveMember(requester)) : Effect.succeed(false),
  };

  const directory = {
    active: Effect.map(Effect.flatMap(PlannerStore, store => store.listActiveDirectory()), (rows): readonly DirectoryEntry[] =>
      rows.map(row => ({ alias: row.name, character: row.character, names: gameNames(row.name, row.character), rank: row.rank, duties: row.duties, class: row.class, spec: row.spec, role: row.role }))),
  };

  const knowledge = {
    search: (words: string) => Effect.flatMap(PlannerStore, store => store.searchKnowledge(searchTerms(words))),
  };

  const schedule = {
    page: ({ limit, offset, now }: { readonly limit: number; readonly offset: number; readonly now: string }) => Effect.gen(function* () {
      const audience = yield* viewerEffect;
      const officer = audience !== "" && (yield* isServingOfficer(audience));
      const raids = yield* Effect.flatMap(PlannerStore, store => store.listUpcomingRaids({ officer: Number(officer), now, audience, limit, offset }));

      if (officer) context.onPrivacy?.("officer");

      return { officer, raids };
    }),
  };

  const rosters = {
    read: ({ raid, now }: { readonly raid: number; readonly now: string }) => Effect.gen(function* () {
      const audience = yield* viewerEffect;
      const target = (yield* resolveCommandRaids(String(raid), now, GUILD_TIME_ZONE, audience))[0];

      if (!target) return null;
      const day = Temporal.Instant.from(target.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
      const roster = yield* readRoster({ member_id: requester }, raid, day);

      if (!roster) return null;

      const officer = audience !== "" && (yield* isServingOfficer(audience));
      const levels = officer && roster.members.length > 0 ? yield* Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()) : null;
      const outs = officer ? yield* readSignupChanges(raid, day) : null;
      const pending = officer ? yield* pendingProposal(target, now) : null;

      if (officer) context.onPrivacy?.("officer");

      return {
        members: roster.members.map(member => ({ names: gameNames(member.display_name, member.character_name), role: member.role, state: member.state, absent: member.absent, level: levels === null ? null : levelNumber(levels, member.character_id) })),
        gaps: roster.gaps,
        levels: levels === null ? null : { observedAt: levelsObservedAt(levels) },
        outs,
        pending: pending === null ? null : proposalView(pending),
      };
    }),
  };

  const secret = env.FORM_SECRET;
  const { requestId } = context;

  const characters = {
    list: Effect.gen(function* () {
      const rows = yield* Effect.flatMap(PlannerStore, store => store.listOwnCharacters(requester));
      const talents = yield* Effect.flatMap(TalentStore, store => store.forCharacters(rows.map(row => row.id)));

      return rows.map((row): Omit<OwnCharacter, "readToken"> => {
        const line = talentLine({ className: row.class, spec: row.spec }, talents.get(row.id));

        return line === null ? row : { ...row, addon_specs: line };
      });
    }),
    receipt: secret === undefined || secret === "" || context.requesterId === undefined || requestId === undefined ? null
      : (row: Omit<OwnCharacter, "readToken">) => Effect.promise(() => characterReadToken(secret, requester, requestId, { id: row.id, firstName: row.first_name, lastName: row.last_name, className: row.class, spec: row.spec, role: row.role, isMain: row.is_main === 1 })),
  };

  const signups = {
    upcoming: ({ limit, now }: { readonly limit: number; readonly now: string }) => Effect.flatMap(PlannerStore, store => store.listOwnSignups(requester, now, limit)),
  };

  return Context.make(PlannerCaller, caller).pipe(
    Context.add(MemberDirectory, directory),
    Context.add(KnowledgePages, knowledge),
    Context.add(RaidSchedule, schedule),
    Context.add(RaidRosters, rosters),
    Context.add(OwnCharacters, characters),
    Context.add(OwnSignups, signups),
    Context.add(RequestTime, { now: context.now ?? new Date().toISOString() }),
  );
}

export function plannerTools(env: PlannerServicesEnv, context: PlannerContext): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const services = plannerServices(env, context);

  return [
    plannerTool(findMember, services),
    plannerTool(searchKnowledge, services),
    plannerTool(raidSchedule, services),
    plannerTool(raidRoster, services),
    plannerTool(myCharacters, services),
    plannerTool(mySignups, services),
  ];
}

export function replyChain(requestId: string, channelId: string, requesterId?: string) {
  return Effect.flatMap(PlannerStore, store => store.readReplyChain(requestId, channelId, requesterId ?? null));
}
