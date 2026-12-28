import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { GearBisRow, GearOutcome } from "../stores/gear-store.ts";
import { MAX_MEMBER_LOOT_INCIDENTS_LIMIT, type Incident } from "../stores/loot-records-store.ts";
import { credit, creditText, QUALIFYING_RAIDS } from "@tiger/core/quartermaster";
import type { ItemPreview } from "../domain/quartermaster.ts";
import type { DropView, LedgerStandings, MemberStandingRead, Season, SeasonAward } from "../stores/quartermaster-store.ts";
import type { LootItem as PrizedItem } from "../stores/qm-items-store.ts";
import type { MemberAttendanceRead } from "../stores/raid-store.ts";
import { isLeaseStop } from "./lease.ts";
import { implement, RequestTime, type Operation, type Stop, type Operations } from "./contract.ts";
import {
  bisListContract,
  GEAR_MESSAGES,
  lootAddonDownloadsContract,
  lootGuideContract,
  lootHistoryContract,
  lootItemContract,
  lootStandingsContract,
  myAttendanceContract,
  myLootContract,
  myLootIncidentsContract,
  noSeason,
  notActive,
  notAGuildMember,
  prizedLootListContract,
  unknownWinner,
  type BisLists,
  type Builds,
  type GearRefusal,
  type GuideSection,
  type GuildHistoryInput,
  type GuildLootAward,
  type GuildLootHistory,
  type LootAddonDownloads,
  type LootGuide,
  type LootHistoryOutput,
  type LootItem,
  type LootStandingsOutput,
  type MyAttendance,
  type MyLootIncidents,
  type MyLootOutput,
  type NotActive,
  type NotAGuildMember,
  type PrizedLootList,
  type UnknownWinner,
} from "./loot-contracts.ts";
import type { GuildLootDrop } from "../stores/loot-view-store.ts";

export class LootCaller extends Context.Service<LootCaller, { readonly memberId: string; readonly isActiveMember: Operation<boolean> }>()("tiger/loot/LootCaller") {}

export interface PrizedRead {
  readonly revision: number;
  readonly items: readonly PrizedItem[];
}

export interface GuildLootFilter {
  readonly now: string;
  readonly days: number;
  readonly query: string | undefined;
  readonly limit: number;
}

export interface GuildLootRead {
  readonly awards: readonly GuildLootAward[];
  readonly drops: readonly GuildLootDrop[];
  readonly note?: string | undefined;
}

export class LootBook extends Context.Service<LootBook, {
  readonly season: Operation<Season | null>;
  readonly preview: (item: string, now: string) => Operation<ItemPreview>;
  readonly lastAward: (item: string) => Operation<DropView | null>;
  readonly lists: (seasonId: number, now: string) => Operation<LedgerStandings>;
  readonly memberByName: (name: string) => Operation<string | null>;
  readonly awards: (filter: { readonly seasonId: number; readonly memberId: string | undefined; readonly itemName: string | undefined; readonly limit: number }) => Operation<readonly SeasonAward[]>;
  readonly prized: Operation<PrizedRead>;
  readonly guild: (filter: GuildLootFilter) => Operation<GuildLootRead>;
}>()("tiger/loot/LootBook") {}

export class LootStanding extends Context.Service<LootStanding, {
  readonly read: (now: string) => Operation<MemberStandingRead>;
}>()("tiger/loot/LootStanding") {}

export class GearLists extends Context.Service<GearLists, {
  readonly bis: (spec: string | undefined) => Operation<{ readonly outcome: GearOutcome; readonly rows: readonly GearBisRow[] }>;
}>()("tiger/loot/GearLists") {}

export class AttendanceBook extends Context.Service<AttendanceBook, {
  readonly read: (limit: number) => Operation<MemberAttendanceRead>;
}>()("tiger/loot/AttendanceBook") {}

export interface IncidentLine extends Incident {
  readonly line: string;
}

export type CallerLootIncidentsRead =
  | { readonly status: "ok"; readonly incidents: readonly IncidentLine[] }
  | { readonly status: "denied" };

export class LootIncidents extends Context.Service<LootIncidents, {
  readonly read: (limit: number) => Operation<CallerLootIncidentsRead>;
}>()("tiger/loot/LootIncidents") {}

export class AddonGuide extends Context.Service<AddonGuide, {
  readonly policyUrl: string;
  readonly addonUrl: string;
  readonly sections: readonly GuideSection[];
}>()("tiger/loot/AddonGuide") {}

export interface PublishedDownloads {
  readonly addonVersion: string;
  readonly installer: Builds | null;
  readonly uploader: Builds;
}

export class AddonDownloads extends Context.Service<AddonDownloads, {
  readonly mayInstall: Operation<boolean>;
  readonly isOfficer: Operation<boolean>;
  readonly published: Operation<PublishedDownloads | null>;
  readonly origin: string;
  readonly page: string;
}>()("tiger/loot/AddonDownloads") {}

export type LootServices = LootCaller | LootBook | LootStanding | GearLists | AttendanceBook | LootIncidents | AddonGuide | AddonDownloads | RequestTime;

const MAX_BIS_ROWS = 120;

const forActive = Effect.fnUntraced(function* <A, E, R>(read: Effect.Effect<A, E, R>): Effect.fn.Return<A, E | NotActive | Stop, R | LootCaller | Operations> {
  const { isActiveMember } = yield* LootCaller;
  const [member, reading] = yield* Effect.all([Effect.exit(isActiveMember), Effect.exit(read)], { concurrency: "unbounded" });

  if (Exit.isFailure(member) && isLeaseStop(member.cause)) return yield* Effect.failCause(member.cause);

  if (Exit.isFailure(reading) && isLeaseStop(reading.cause)) return yield* Effect.failCause(reading.cause);

  if (Exit.isFailure(member)) return yield* Effect.failCause(member.cause);

  if (!member.value) return yield* Effect.fail(notActive);

  if (Exit.isFailure(reading)) return yield* Effect.failCause(reading.cause);

  return reading.value;
});

const signed = (entry: { readonly num: string; readonly den: string }): string => creditText(credit(BigInt(entry.num), BigInt(entry.den)));

const readMyLoot = Effect.fnUntraced(function* (): Effect.fn.Return<MyLootOutput, NotActive | Stop, LootStanding | RequestTime | Operations> {
  const { now } = yield* RequestTime;
  const result = yield* (yield* LootStanding).read(now);

  if (result.status === "denied") return yield* Effect.fail(notActive);

  if (result.standing === null) return noSeason;
  const { season, qualified, creditedRaids, ledgers } = result.standing;

  return {
    season: season.name,
    qualified,
    creditedRaids,
    qualifiesAfterRaids: QUALIFYING_RAIDS,
    ledgers: ledgers.map(ledger => ({ ledger: ledger.ledger, credit: creditText(ledger.credit), turn: ledger.position, of: ledger.members })),
    note: ledgers.length === 0 ? "The caller joins each ledger at the back when they first claim." : undefined,
  };
});

export const myLoot = implement(myLootContract, () => forActive(readMyLoot()));

const readLootItem = Effect.fnUntraced(function* (name: string): Effect.fn.Return<LootItem, Stop, LootBook | RequestTime | Operations> {
  const { now } = yield* RequestTime;
  const book = yield* LootBook;
  const [preview, last] = yield* Effect.all([book.preview(name, now), book.lastAward(name)], { concurrency: "unbounded" });
  const result = last?.drop.result ?? null;

  return {
    item: preview.itemName,
    prized: preview.prized,
    ifYouClaimNeed: preview.need === null ? null : {
      group: preview.need.group,
      ledger: preview.need.ledger,
      yourRecord: preview.standing === null ? null : { credit: creditText(preview.standing.credit), turn: preview.standing.position, of: preview.standing.members },
    },
    lastAward: last === null || result === null ? null : {
      item: last.drop.item_name,
      boss: last.drop.boss,
      raid: last.raidTitle,
      state: last.drop.state,
      group: result.group,
      ledger: result.ledger,
      contested: result.contested,
      winner: result.entries.find(entry => entry.memberId === last.drop.winner_id)?.name ?? null,
      entries: result.entries.map(entry => ({ name: entry.name, claim: entry.claim, credit: entry.before === undefined ? null : signed(entry.before), turn: entry.before?.turn ?? null, reason: entry.reason })),
    },
    note: preview.need === null ? "The loot season has not started." : "A preview from the current record. The claims in the game decide.",
  };
});

export const lootItem = implement(lootItemContract, ({ item }) => forActive(readLootItem(item)));

const readLootStandings = Effect.fnUntraced(function* (ledger: "ordinary" | "prized" | "offspec"): Effect.fn.Return<LootStandingsOutput, Stop, LootBook | LootCaller | RequestTime | Operations> {
  const { now } = yield* RequestTime;
  const { memberId } = yield* LootCaller;
  const book = yield* LootBook;
  const season = yield* book.season;

  if (season === null) return noSeason;
  const rows = (yield* book.lists(season.id, now))[ledger];
  const own = rows.find(row => row.memberId === memberId);

  return {
    season: season.name,
    ledger,
    members: rows.length,
    you: own === undefined ? null : { position: own.position, credit: own.credit, turn: own.turn, wins: own.wins, qualified: own.qualified, new: own.isNew },
    rows: rows.map(row => ({ position: row.position, name: row.name, credit: row.credit, turn: row.turn, wins: row.wins, qualified: row.qualified, new: row.isNew })),
    note: "A higher credit wins a contested item; the earlier turn breaks an exact tie. A recruit (not qualified) comes after the qualified members on a prized item.",
  };
});

export const lootStandings = implement(lootStandingsContract, ({ ledger }) => forActive(readLootStandings(ledger)));

const readLootHistory = Effect.fnUntraced(function* (request: { readonly member?: string; readonly item?: string; readonly limit: number }): Effect.fn.Return<LootHistoryOutput, UnknownWinner | Stop, LootBook | Operations> {
  const book = yield* LootBook;
  const [season, winnerId] = yield* Effect.all([book.season, request.member === undefined ? Effect.succeed(undefined) : book.memberByName(request.member)], { concurrency: "unbounded" });

  if (season === null) return noSeason;

  if (winnerId === null) return yield* Effect.fail(unknownWinner);
  const awards = yield* book.awards({ seasonId: season.id, memberId: winnerId, itemName: request.item, limit: request.limit });

  return {
    season: season.name,
    awards: awards.map(award => ({
      date: award.raidDate,
      raid: award.raid,
      boss: award.boss,
      item: award.itemName,
      winner: award.winner,
      kind: award.kind,
      ledger: award.ledger,
      group: award.group,
      claimants: award.claimantCount,
      creditChange: award.change,
      reason: award.reason,
      entries: award.claimants.map(entry => ({ name: entry.name, claim: entry.claim, credit: entry.creditBefore, turn: entry.turnBefore, reason: entry.reason })),
    })),
    note: awards.length === 0 ? "No award matches." : "The newest first. A change is the credit change of the winner; null means nobody else claimed.",
  };
});

const readGuildLootHistory = Effect.fnUntraced(function* (
  request: GuildHistoryInput,
): Effect.fn.Return<GuildLootHistory, NotActive | Stop, LootBook | LootCaller | RequestTime | Operations> {
  if (!(yield* (yield* LootCaller).isActiveMember)) return yield* Effect.fail(notActive);
  const { now: asOf } = yield* RequestTime;
  const result = yield* (yield* LootBook).guild({ now: asOf, days: request.days, query: request.query, limit: request.limit });

  return { scope: "guild", asOf, ...result };
});

export const lootHistory = implement(lootHistoryContract, input => "scope" in input ? readGuildLootHistory(input) : forActive(readLootHistory(input)));

const readPrizedLootList = Effect.fnUntraced(function* (): Effect.fn.Return<PrizedLootList, Stop, LootBook | Operations> {
  const { revision, items } = yield* (yield* LootBook).prized;

  return {
    version: revision,
    prized: items.map(entry => ({ name: entry.name, itemId: entry.item_id })),
    note: "Legendary items are prized without a list entry. A change applies from the next raid.",
  };
});

export const prizedLootList = implement(prizedLootListContract, () => forActive(readPrizedLootList()));

const readLootGuide = Effect.fnUntraced(function* ({ section, query }: { readonly section?: string; readonly query?: string }): Effect.fn.Return<LootGuide, Stop, AddonGuide | Operations> {
  const { policyUrl, addonUrl, sections } = yield* AddonGuide;
  const urls = { policyUrl, addonUrl };
  const summaries = sections.map(entry => ({ id: entry.id, title: entry.title, summary: entry.summary }));

  if (section !== undefined) return { ...urls, section: sections.find(entry => entry.id === section) ?? null };

  if (query === undefined) return { ...urls, sections: summaries };
  const terms = query.toLowerCase().split(/\s+/u).filter(term => term.length >= 2);

  const matches = sections.flatMap(entry => {
    const topics = entry.topics.filter(topic => {
      const haystack = `${entry.title} ${entry.summary} ${topic.heading} ${topic.text}`.toLowerCase();

      return terms.some(term => haystack.includes(term));
    });

    return topics.length === 0 ? [] : [{ id: entry.id, title: entry.title, topics }];
  });

  return { ...urls, matches, sections: summaries };
});

export const lootGuide = implement(lootGuideContract, input => readLootGuide(input));

const readAddonDownloads = Effect.fnUntraced(function* (): Effect.fn.Return<LootAddonDownloads, NotAGuildMember | Stop, AddonDownloads | Operations> {
  const downloads = yield* AddonDownloads;
  const [mayInstall, officer, published] = yield* Effect.all([downloads.mayInstall, downloads.isOfficer, downloads.published], { concurrency: "unbounded" });

  if (!mayInstall) return yield* Effect.fail(notAGuildMember);
  const { origin, page } = downloads;

  if (published === null) return { published: false, page, message: "The downloads are not published yet. Try again after the next release." };

  const shared = {
    published: true,
    addonVersion: published.addonVersion,
    raiderInstaller: published.installer,
    raiderPage: page,
    note: "The program is not signed yet. Open it, then click the button on the page that opens in the browser. Link a PC for an officer with manage_loot_addon (action link) when there is no browser.",
  } as const;

  if (!officer) return shared;

  return { ...shared, officerUploader: published.uploader, officerPage: `${origin}/officers/addon` };
});

export const lootAddonDownloads = implement(lootAddonDownloadsContract, () => forActive(readAddonDownloads()));

const readBis = Effect.fnUntraced(function* (input: { readonly spec?: string; readonly class?: string }): Effect.fn.Return<BisLists, GearRefusal | Stop, GearLists | Operations> {
  const result = yield* (yield* GearLists).bis(input.spec);

  if (result.outcome !== "ok") return yield* Effect.fail({ error: GEAR_MESSAGES[result.outcome] });
  const wanted = input.class?.toLowerCase();
  const rows = result.rows.filter(row => wanted === undefined || row.class.toLowerCase() === wanted);

  if (rows.length === 0) return yield* Effect.fail({ error: GEAR_MESSAGES.not_approved });
  const lists = new Map<number, { class: string; spec: string; phase: string; version: number; items: { slot: string; item: string; source: string; url: string | null }[] }>();

  for (const row of rows.slice(0, MAX_BIS_ROWS)) {
    const list = lists.get(row.list_id) ?? { class: row.class, spec: row.spec, phase: row.phase, version: row.version, items: [] };
    list.items.push({ slot: row.item_slot, item: row.item_name, source: row.item_source, url: row.item_url });
    lists.set(row.list_id, list);
  }

  return { lists: [...lists.values()], truncated: rows.length > MAX_BIS_ROWS };
});

export const bisList = implement(bisListContract, input => readBis(input));

const readMyAttendance = Effect.fnUntraced(function* (limit: number): Effect.fn.Return<MyAttendance, NotActive | Stop, AttendanceBook | LootCaller | Operations> {
  if (!(yield* (yield* LootCaller).isActiveMember)) return yield* Effect.fail(notActive);
  const record = yield* (yield* AttendanceBook).read(limit);

  if (record.status === "denied") return yield* Effect.fail(notActive);

  return {
    recorded: record.totals.reduce((sum, row) => sum + row.n, 0),
    totals: Object.fromEntries(record.totals.map(row => [row.status, row.n])),
    raids: record.raids.map(raid => ({ raid: raid.raid, title: raid.title, starts_at: raid.starts_at, status: raid.status, minutes: raid.minutes })),
    basis: "Attendance that an officer recorded. A raid with no row has no record yet.",
  };
});

export const myAttendance = implement(myAttendanceContract, ({ limit }) => readMyAttendance(limit));

const readMyLootIncidents = Effect.fnUntraced(function* (): Effect.fn.Return<MyLootIncidents, NotActive | Stop, LootIncidents | LootCaller | Operations> {
  if (!(yield* (yield* LootCaller).isActiveMember)) return yield* Effect.fail(notActive);
  const record = yield* (yield* LootIncidents).read(MAX_MEMBER_LOOT_INCIDENTS_LIMIT);

  if (record.status === "denied") return yield* Effect.fail(notActive);

  return {
    incidents: record.incidents.map(row => ({ id: row.id, kind: row.kind, item: row.itemName, from: row.fromName, to: row.toName, summary: row.summary, recordedAt: row.recordedAt, resolution: row.resolution, resolvedAt: row.resolvedAt, line: row.line })),
    basis: "The loot incident ledger. An incident is a visible note; it does not change the books.",
  };
});

export const myLootIncidents = implement(myLootIncidentsContract, () => readMyLootIncidents());
