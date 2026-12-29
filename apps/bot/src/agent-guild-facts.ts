import { RAIDING_RANKS } from "./capabilities/planner.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { foldName } from "@tiger/core/name-fold";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { RequestTime } from "./capabilities/contract.ts";
import { GuildFactsRecords, guildFacts, type Arguments, type RosterInput } from "./capabilities/guild-facts.ts";
import { containsText, since } from "./domain/guild-record-filters.ts";
import { gameNames } from "@tiger/core/game-name";
import type { BotOperation } from "./operation-layer.ts";
import type { D1Failed } from "./stores/d1.ts";
import { GuildFactsStore, type CharacterLookupRow, type RankCountRow } from "./stores/guild-facts-store.ts";
import { TalentStore, talentView } from "./stores/talent-store.ts";

interface FactsContext {
  readonly requester: string;
  readonly now: string;
}

const raids = (ctx: FactsContext, input: Arguments, canReadAttendance: boolean) =>
  Effect.gen(function*() {
    const window = since(ctx.now, input.days ?? 90);
    const filter = containsText(input.query);
    const store = yield* GuildFactsStore;
    const { totals, past, upcoming, bosses } = yield* store.readRaidOverview({ now: ctx.now, window, filter, limit: input.limit });

    return {
      totals: { raidsHeld: totals?.held ?? 0, raidsUpcoming: totals?.upcoming ?? 0, raidsCancelled: totals?.cancelled ?? 0, firstRaid: totals?.first_held ?? null, latestRaid: totals?.last_held ?? null },
      note: (totals?.held ?? 0) === 0 ? "The guild has not held a raid yet." : undefined,
      attendedNames: canReadAttendance ? "Use raid_attendance in officer chat or a DM for recorded names. Never fill them from signups, logs or join dates." : undefined,
      upcoming,
      past,
      bosses,
    };
  });

function formatRosterSummary(rows: readonly RankCountRow[]) {
  const raidRosterRows = rows.filter(row => ["raider", "officer", "gm"].includes(row.rank));
  const activeRaidRosterCount = raidRosterRows.reduce((total, row) => total + row.members, 0);
  const tank = raidRosterRows.reduce((total, row) => total + row.tank, 0);
  const healer = raidRosterRows.reduce((total, row) => total + row.healer, 0);
  const melee = raidRosterRows.reduce((total, row) => total + row.melee, 0);
  const ranged = raidRosterRows.reduce((total, row) => total + row.ranged, 0);

  const activeRaidRosterRoleCounts = {
    tank,
    healer,
    melee,
    ranged,
    unrecorded: activeRaidRosterCount - tank - healer - melee - ranged,
  };

  return {
    activeRaidRosterCount,
    activeRaidRosterRoleCounts,
    rankCounts: rows.map(row => ({ rank: row.rank, members: row.members })),
    note: "Raid roster count: active members with rank 'raider', 'officer' or 'gm', one per member. rankCounts keeps every rank separate. Rank 'member' is a non-raiding social rank (raiding: false); never count or suggest 'member'-rank players for raid roles or compositions. Alts and missing main characters or specs do not change the count. No bench or reserve assignment is inferred.",
  };
}

export const readRosterSummary = (): Effect.Effect<ReturnType<typeof formatRosterSummary>, D1Failed, GuildFactsStore> =>
  Effect.flatMap(GuildFactsStore, store => store.readRosterCounts()).pipe(Effect.map(formatRosterSummary));

const namedMembers = (query: string | undefined) => {
  const wanted = foldName(query ?? "");

  if (wanted === "") return Effect.succeed([]);

  return Effect.gen(function*() {
    const store = yield* GuildFactsStore;
    const { members, characters } = yield* store.readNamedMemberSource();
    const byMember = new Map<string, readonly CharacterLookupRow[]>();

    for (const character of characters) byMember.set(character.member_id, [...byMember.get(character.member_id) ?? [], character]);

    return members.flatMap(member => {
      const own = byMember.get(member.id) ?? [];

      if (!foldName(member.name).includes(wanted) && !own.some(character => foldName(character.name).includes(wanted))) return [];
      const active = own.filter(character => character.active === 1);

      return [{ ...member, ...gameNames(member.name, active.find(row => row.is_main === 1)?.name), raiding: RAIDING_RANKS.has(member.rank), characters: active.length === 0 ? null : active.map(character => `${character.name} (${character.class} ${character.spec})`).join(", ") }];
    }).slice(0, 10);
  });
};

const readAddonSpecs = (memberIds: readonly string[]) => {
  const found = new Map<string, readonly { character: string; addonSpecs: string; activeSpec: string | null; meSpec: string; differsFromMe: boolean; classDiffers: boolean }[]>();

  if (memberIds.length === 0) return Effect.succeed(found);

  return Effect.gen(function*() {
    const facts = yield* GuildFactsStore;
    const characters = yield* facts.readActiveCharactersForMembers(memberIds);
    const talentStore = yield* TalentStore;
    const talents = yield* talentStore.forCharacters(characters.map(character => character.id));

    for (const character of characters) {
      const read = talents.get(character.id);

      if (read === undefined) continue;
      const view = talentView({ className: character.class, spec: character.spec }, read);

      found.set(character.member_id, [...found.get(character.member_id) ?? [], {
        character: `${character.first_name} ${character.last_name}`, addonSpecs: view.text, activeSpec: view.activeSpec,
        meSpec: character.spec, differsFromMe: view.specDiffers, classDiffers: view.classDiffers,
      }]);
    }

    return found;
  });
};

const loadOfficerApplicationCounts = Effect.fnUntraced(function*() {
  const store = yield* GuildFactsStore;
  const counts = yield* store.readOfficerApplicationCounts();

  return {
    applicationsByStatus: counts.applications,
    openTrialReviews: counts.openTrialReviews,
    note: "Counts only. Application answers and review scores are never shown.",
  };
});

const members = (ctx: FactsContext, input: Arguments, officer: boolean) =>
  Effect.gen(function*() {
    const withMention = <T extends { id: string }>(rows: readonly T[]) => rows.map(row => ({ ...row, mention: `<@${row.id}>` }));

    if (input.query) {
      const named = yield* namedMembers(input.query);
      const addonSpecs = yield* readAddonSpecs(named.map(member => member.id));

      return { matches: withMention(named).map(member => addonSpecs.has(member.id) ? { ...member, addonSpecs: addonSpecs.get(member.id) } : member) };
    }

    const window = since(ctx.now, input.days ?? 30);

    const [roster, memberWindow, officerCounts] = yield* Effect.all([
      readRosterSummary(),
      Effect.flatMap(GuildFactsStore, store => store.readMemberWindow(window, input.limit)),
      officer ? loadOfficerApplicationCounts() : Effect.succeed(undefined),
    ], { concurrency: "unbounded" });

    const joinedWithStatus = memberWindow.joined.map(row => ({ ...row, ...gameNames(row.name, row.character), raiding: RAIDING_RANKS.has(row.rank) }));

    return {
      ...roster,
      crewCounts: memberWindow.crews,
      joinedInWindow: withMention(joinedWithStatus),
      leftInWindow: memberWindow.leftInWindow,
      trials: withMention(memberWindow.trials.map(row => ({ ...row, ...gameNames(row.name, row.character) }))),
      officerCounts,
    };
  });

const rosterPage = ({ offset, limit }: RosterInput) =>
  Effect.flatMap(GuildFactsStore, store => store.readRosterPage(offset, limit)).pipe(
    Effect.map(rows => ({
      members: rows.slice(0, limit).map(row => ({ ...gameNames(row.discord, row.character), mention: row.mention, role: row.role })),
      nextOffset: rows.length > limit ? offset + limit : null,
    })),
  );

export const guildFactsTool = (ctx: FactsContext): ReadOnlyTextTool<Error | D1Failed, BotOperation> =>
  chatTool(guildFacts, Context.make(GuildFactsRecords, {
    caller: () => Effect.flatMap(GuildFactsStore, store => store.readCaller(ctx.requester)),
    roster: rosterPage,
    raids: (input, lead) => raids(ctx, input, lead),
    members: (input, officer) => members(ctx, input, officer),
  }).pipe(Context.add(RequestTime, { now: ctx.now })));
