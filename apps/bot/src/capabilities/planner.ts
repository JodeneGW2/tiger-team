import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { crewOfRaidTitle } from "@tiger/core/crews";
import { foldName, plainName } from "@tiger/core/name-fold";
import { implement, RequestTime, type Contract, type Operation } from "./contract.ts";
import {
  findMemberContract, myCharactersContract, mySignupsContract, noRoster, notAMember, raidRosterContract, raidScheduleContract, searchKnowledgeContract,
  type FoundMember, type KnowledgeSection, type OwnCharacter, type OwnSignup, type PendingProposal, type PersonNames, type RosterRead, type ScheduledRaid, type SignupChange,
} from "./planner-contracts.ts";

export class PlannerCaller extends Context.Service<PlannerCaller, { readonly isActiveMember: Operation<boolean> }>()("tiger/planner/PlannerCaller") {}

export interface DirectoryEntry {
  readonly alias: string;
  readonly character: string | null;
  readonly names: PersonNames;
  readonly rank: string;
  readonly duties: string;
  readonly class: string | null;
  readonly spec: string | null;
  readonly role: string | null;
}

export class MemberDirectory extends Context.Service<MemberDirectory, { readonly active: Operation<readonly DirectoryEntry[]> }>()("tiger/planner/MemberDirectory") {}

export class KnowledgePages extends Context.Service<KnowledgePages, { readonly search: (words: string) => Operation<readonly KnowledgeSection[]> }>()("tiger/planner/KnowledgePages") {}

export interface RaidRow {
  readonly id: number;
  readonly title: string;
  readonly instance: string;
  readonly size: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly is_optional: number;
  readonly status: string;
  readonly held_until: string | null;
  readonly draftExpiresAt: string | null;
  readonly confirmedAt: string | null;
}

export class RaidSchedule extends Context.Service<RaidSchedule, {
  readonly page: (request: { readonly limit: number; readonly offset: number; readonly now: string }) => Operation<{ readonly officer: boolean; readonly raids: readonly RaidRow[] }>;
}>()("tiger/planner/RaidSchedule") {}

export interface RosterView {
  readonly members: readonly { readonly names: PersonNames; readonly role: string; readonly state: string; readonly absent: boolean; readonly level: number | null }[];
  readonly gaps: RosterRead["gaps"];
  readonly levels: { readonly observedAt: string | null } | null;
  readonly outs: { readonly changes: readonly SignupChange[]; readonly truncated: boolean } | null;
  readonly pending: PendingProposal | null;
}

export class RaidRosters extends Context.Service<RaidRosters, {
  readonly read: (request: { readonly raid: number; readonly now: string }) => Operation<RosterView | null>;
}>()("tiger/planner/RaidRosters") {}

export class OwnCharacters extends Context.Service<OwnCharacters, {
  readonly list: Operation<readonly Omit<OwnCharacter, "readToken">[]>;
  readonly receipt: ((character: Omit<OwnCharacter, "readToken">) => Operation<string>) | null;
}>()("tiger/planner/OwnCharacters") {}

export class OwnSignups extends Context.Service<OwnSignups, {
  readonly upcoming: (request: { readonly limit: number; readonly now: string }) => Operation<readonly OwnSignup[]>;
}>()("tiger/planner/OwnSignups") {}

export type PlannerServices = PlannerCaller | MemberDirectory | KnowledgePages | RaidSchedule | RaidRosters | OwnCharacters | OwnSignups | RequestTime;

type Input<C extends Contract> = C["input"]["Type"];

export const RAIDING_RANKS: ReadonlySet<string> = new Set(["gm", "officer", "raider", "founding", "trial", "reserve"]);

const MAX_FOUND = 20;

const member = Effect.gen(function*() {
  if (!(yield* (yield* PlannerCaller).isActiveMember)) return yield* Effect.fail(notAMember);
});

const exactName = (value: string): string => plainName(value).toLowerCase().replace(/\s+/gu, " ");

function memberMatchRank(entry: DirectoryEntry, wanted: string, wantedExact: string): number | null {
  if (entry.character !== null && exactName(entry.character) === wantedExact) return 0;

  if (exactName(entry.alias) === wantedExact) return 1;

  if (entry.character !== null && foldName(entry.character) === wanted) return 2;

  if (foldName(entry.alias) === wanted) return 3;

  if (foldName(entry.alias).includes(wanted) || (entry.character !== null && foldName(entry.character).includes(wanted))) return 4;

  return null;
}

export const findMember = implement(findMemberContract, Effect.fnUntraced(function*({ name }: Input<typeof findMemberContract>) {
  const wanted = foldName(name);

  if (wanted === "") return [];
  const wantedExact = exactName(name);
  const entries = yield* (yield* MemberDirectory).active;

  return entries
    .flatMap(entry => {
      const rank = memberMatchRank(entry, wanted, wantedExact);

      return rank === null ? [] : [{ rank, entry }];
    })
    .sort((left, right) => left.rank - right.rank)
    .slice(0, MAX_FOUND)
    .map(({ entry }): FoundMember => ({
      name: entry.names.name, rank: entry.rank, duties: entry.duties, character: entry.names.character, class: entry.class, spec: entry.spec, role: entry.role, discord: entry.names.discord, raiding: RAIDING_RANKS.has(entry.rank),
    }));
}));

export const searchKnowledge = implement(searchKnowledgeContract, ({ query }: Input<typeof searchKnowledgeContract>) => KnowledgePages.pipe(Effect.flatMap(pages => pages.search(query))));

const discordTime = (iso: string) => `<t:${Math.floor(Date.parse(iso) / 1_000)}:F>`;

export const raidSchedule = implement(raidScheduleContract, Effect.fnUntraced(function*({ limit, offset }: Input<typeof raidScheduleContract>) {
  yield* member;
  const { now } = yield* RequestTime;
  const { officer, raids } = yield* (yield* RaidSchedule).page({ limit, offset, now });

  return raids.map((row): ScheduledRaid => {
    const { held_until: heldUntil, draftExpiresAt, confirmedAt, ...raid } = row;

    return {
      ...raid,
      kind: raid.is_optional ? "optional" : "official",
      crew: raid.is_optional ? null : crewOfRaidTitle(raid.title),
      roster: officer ? { draftExpiresAt, confirmedAt } : undefined,
      discord_start: discordTime(raid.starts_at),
      held: heldUntil === null ? undefined : true,
      posts_at: heldUntil === null ? undefined : discordTime(heldUntil),
    };
  });
}));

export const raidRoster = implement(raidRosterContract, Effect.fnUntraced(function*({ raid }: Input<typeof raidRosterContract>) {
  yield* member;
  const { now } = yield* RequestTime;
  const view = yield* (yield* RaidRosters).read({ raid, now });

  if (view === null) return yield* Effect.fail(noRoster);
  const { levels, outs, pending } = view;

  return {
    members: view.members.map(({ names, role, state, absent, level }) => ({ ...names, role, state, absent, level: levels === null ? undefined : level })),
    gaps: view.gaps,
    levelsObservedAt: levels === null ? undefined : levels.observedAt,
    signupChanges: outs === null || outs.changes.length === 0 ? undefined : outs.changes,
    signupChangesTruncated: outs?.truncated ? true : undefined,
    pendingProposal: pending ?? undefined,
  };
}));

export const myCharacters = implement(myCharactersContract, Effect.fnUntraced(function*() {
  yield* member;
  const { list, receipt } = yield* OwnCharacters;
  const characters = yield* list;

  return receipt === null ? characters : yield* Effect.forEach(characters, character => receipt(character).pipe(Effect.map((readToken): OwnCharacter => ({ ...character, readToken }))), { concurrency: "unbounded" });
}));

export const mySignups = implement(mySignupsContract, Effect.fnUntraced(function*({ limit }: Input<typeof mySignupsContract>) {
  yield* member;
  const { now } = yield* RequestTime;

  return yield* (yield* OwnSignups).upcoming({ limit, now });
}));
