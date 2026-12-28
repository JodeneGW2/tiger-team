import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AmbiguousItem, ItemRef, LootItem } from "../stores/qm-items-store.ts";
import type { CheckItemRefsOutcome, lootItems, MapItemSeasonOutcome, reviewLootItems, ReviewLootItemsOutcome } from "../domain/quartermaster.ts";
import type { SeasonRow, StartSeasonOutcome } from "../stores/quartermaster-store.ts";
import type { Chat } from "./chat-tool.ts";
import { defineContract, implement, Refusal, refuse, strictFields, whenApproved, type Operation } from "./contract.ts";
import { Snowflake } from "./discord-id.ts";
import { orderParameters, strictParameters, trimmedCodePoints, trimmedRange } from "./effect-parameters.ts";
import { LOOT_GEAR_OFFICER_ACCESS } from "./loot-access.ts";
import { NO_RAID, type OfficerCheck, RaidId, requireOfficer } from "./raid-common.ts";

const READ = { readOnly: true } as const;

const WRITE = { readOnly: false } as const;

const MAX_ITEMS = 60;

const LOOT_ITEM_FILTERS = ["unreviewed", "prized", "ordinary", "all", "needsSeason"] as const;

const DEFAULT_LOOT_ITEM_FILTER = "unreviewed" as const;

const SEASON_SHOW = ["prized", "ordinary", "offspec", "explainer"] as const;

const DEFAULT_SEASON_NAME = "Season 1" as const;

const INVALID_RECORD_LOOT_AWARD = "Give the raid id, the member's Discord id, the item, the boss and a one-line reason. Nothing was changed.";

const INVALID_LIST_LOOT_ITEMS = "Give filter unreviewed, prized, ordinary, all or needsSeason, and an optional raid id. Nothing was read.";

const INVALID_START_LOOT_SEASON = "Give confirm true after the officer said yes, and optionally a season name, or give only show. Nothing was started.";

const ItemText = trimmedRange(1, 100);

const AwardText = trimmedCodePoints(1, 100);

const AwardReason = trimmedCodePoints(1, 200);

const SeasonName = trimmedCodePoints(1, 40);

type LootItemQueryFilter = Parameters<typeof lootItems>[0];

type LootItemsRead = Effect.Success<ReturnType<typeof lootItems>>;

type LootReviews = Parameters<typeof reviewLootItems>[1];

const RecordLootAwardInput = Schema.Struct({
  raid: RaidId,
  memberId: Snowflake,
  item: AwardText,
  boss: AwardText,
  reason: AwardReason,
  secondCopy: Schema.optionalKey(Schema.Boolean),
});

const RecordLootAwardOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("unchanged"), message: Schema.String }),
  Schema.Struct({
    outcome: Schema.Literals(["ok", "already_recorded"]),
    raid: Schema.Struct({ id: Schema.Int, label: Schema.String }),
    item: Schema.String,
    boss: Schema.NullOr(Schema.String),
    message: Schema.String,
  }),
]);

const ListLootItemsInput = Schema.Struct({
  filter: Schema.Literals(LOOT_ITEM_FILTERS)
    .annotate({ default: DEFAULT_LOOT_ITEM_FILTER })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LOOT_ITEM_FILTER))),
  raid: Schema.optionalKey(RaidId),
});

const ListLootItemsOutput = Schema.Struct({
  revision: Schema.Int,
  seasons: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.Literals(["open", "closed"]) })),
  items: Schema.Array(Schema.Struct({
    itemId: Schema.NullOr(Schema.Int), name: Schema.String, quality: Schema.NullOr(Schema.Int), status: Schema.Literals(["unreviewed", "ordinary", "prized"]),
    season: Schema.NullOr(Schema.String), boss: Schema.NullOr(Schema.String), raid: Schema.NullOr(Schema.Int), line: Schema.String,
  })),
  more: Schema.Int,
});

const StartLootSeasonInput = Schema.Struct({
  name: SeasonName
    .annotate({ default: DEFAULT_SEASON_NAME })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SEASON_NAME))),
  confirm: Schema.optionalKey(Schema.Literal(true)),
  show: Schema.optionalKey(Schema.Literals(SEASON_SHOW)),
}).check(Schema.makeFilter(args => args.confirm === true || args.show !== undefined));

const StartLootSeasonOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("shown"), message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("started"), season: Schema.String, from: Schema.NullOr(Schema.String), membersInEachLedger: Schema.Int, seed: Schema.NullOr(Schema.String), message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literals(["open_already", "waiting"]), message: Schema.String }),
]);

const GEAR_REFUSALS = new Map<string, string>(Object.entries({
  not_authorized: "Only the Loot & Gear Officer or the GM can do this. Nothing was changed.",
  invalid: "Something is off with the item, the boss or the reason (the boss must be on that raid's boss list). Nothing was changed.",
  missing_raid: "That raid is not found. Nothing was changed.",
  raid_not_current: "That raid has not started or is cancelled. Nothing was changed.",
  raid_open: "The addon books the loot while a raid is live and until it settles the raid. Record an award here after that. Nothing was changed.",
  addon_booked: "The addon already booked this item from this boss in this raid. Check the loot incidents to correct it. Nothing was changed.",
  target_not_eligible: "That member cannot get raid loot. Nothing was changed.",
  target_archived: "That member is not active or has no main character. Nothing was changed.",
  missing_main: "That member has no main character. Nothing was changed.",
}));

export interface AwardRaid {
  readonly id: number;
  readonly status: string;
  readonly label: string;
}

export interface SavedAward {
  readonly outcome: string;
  readonly created: boolean;
  readonly record: { readonly item_name: string; readonly boss: string | null } | null;
}

export interface SaveAwardInput {
  readonly raidId: number;
  readonly memberId: string;
  readonly itemName: string;
  readonly boss: string;
  readonly reason: string;
  readonly interactionId: string;
  readonly secondCopy?: boolean | undefined;
}

export interface LootAwardJobs extends OfficerCheck {
  readonly callKey: () => Operation<string>;
  readonly raid: (id: number) => Operation<AwardRaid | null>;
  readonly save: (award: SaveAwardInput) => Operation<SavedAward>;
}

export class LootAward extends Context.Service<LootAward, LootAwardJobs>()("tiger/capabilities/LootAward") {}

const recordLootAwardContract = defineContract({
  name: "record_loot_award",
  description: "Record that a member received an item, like /officer loot record. The game addon books live loot, so this is for a raid that ended and was settled (or had no addon evidence). It is refused while the raid is live or the addon has not settled it, and for an item that the addon booked from that boss in that raid; point the officer to loot_incidents and manage_loot_incident for a correction of a booked copy. Give the raid id (read guild_facts topic raids; ask when unclear), the member's Discord id, item, boss and reason. Only ok is recorded. A second copy needs secondCopy true. Loot & Gear Officer or GM only.",
  access: LOOT_GEAR_OFFICER_ACCESS.record_loot_award,
  parameters: strictParameters(RecordLootAwardInput),
  chat: { arguments: "required", invalid: INVALID_RECORD_LOOT_AWARD } as const satisfies Chat,
  input: RecordLootAwardInput,
  decodeOptions: strictFields,
  output: RecordLootAwardOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const recordLootAwardAction = implement(recordLootAwardContract, args => Effect.gen(function*() {
  const jobs = yield* LootAward;

  yield* requireOfficer(jobs);
  const raid = yield* jobs.raid(args.raid);

  if (raid === null || raid.status === "cancelled") return yield* refuse(NO_RAID);

  const interactionId = `agent-${yield* jobs.callKey()}`;
  const baseAward = { raidId: raid.id, memberId: args.memberId, itemName: args.item, boss: args.boss, reason: args.reason, interactionId };
  const awardInput: SaveAwardInput = args.secondCopy === undefined ? baseAward : { ...baseAward, secondCopy: args.secondCopy };

  const result = yield* jobs.save(awardInput);

  if (result.outcome === "duplicate") {
    return { outcome: "unchanged", message: "That member has this item recorded for this raid already. If they got a second copy, call again with secondCopy true. Nothing was changed." } as const;
  }

  if (result.record === null) return yield* refuse(GEAR_REFUSALS.get(result.outcome) ?? "The award could not be saved. Nothing was changed.");

  return { outcome: result.created ? "ok" : "already_recorded", raid: { id: raid.id, label: raid.label }, item: result.record.item_name, boss: result.record.boss, message: result.created ? "Saved. The review updates soon." : "That award was recorded already. Nothing new was changed." } as const;
}));

export type PrizedChange =
  | { readonly outcome: "not_authorized" }
  | { readonly outcome: "not_found"; readonly text: string }
  | { readonly outcome: "ambiguous"; readonly text: string }
  | { readonly outcome: "saved"; readonly revision: number; readonly text: string };

export interface LootWords {
  readonly itemRef: (text: string) => ItemRef;
  readonly itemLine: (item: LootItem, seasons?: ReadonlyMap<number, string>) => string;
  readonly seasonNames: (seasons: readonly { readonly id: number; readonly name: string }[]) => ReadonlyMap<number, string> | undefined;
  readonly prizedSaved: (revision: number) => string;
  readonly ambiguousItem: (ambiguous: AmbiguousItem) => string;
  readonly mapReply: (season: string, result: { readonly changed: number; readonly missing: number; readonly raidIds: readonly number[] }, closed: boolean) => string;
  readonly mapRefusals: Readonly<Record<"not_authorized" | "no_season", string>>;
}

export interface LootItemReadJobs extends OfficerCheck {
  readonly lootItems: (filter: LootItemQueryFilter, raidId?: number) => Operation<LootItemsRead>;
  readonly seasons: () => Operation<readonly SeasonRow[]>;
  readonly words: Pick<LootWords, "itemLine" | "seasonNames">;
}

export class LootItemReads extends Context.Service<LootItemReads, LootItemReadJobs>()("tiger/capabilities/LootItemReads") {}

const listLootItemsContract = defineContract({
  name: "list_loot_items",
  description: "List the loot items that the bot learned from raids, like the officer notice after a raid. Give filter unreviewed (the default: new drops that nobody reviewed), prized, ordinary, all, or needsSeason (items with no loot season while more than one season exists), and an optional raid id for the items first seen in that raid. Each item has its name, item id, quality, status, season and the boss. Also gives the loot seasons, the revision of the prized list. Any officer or the GM.",
  access: LOOT_GEAR_OFFICER_ACCESS.list_loot_items,
  parameters: orderParameters(strictParameters(Schema.toType(ListLootItemsInput))),
  chat: { arguments: "required", invalid: INVALID_LIST_LOOT_ITEMS } as const satisfies Chat,
  input: ListLootItemsInput,
  decodeOptions: strictFields,
  output: ListLootItemsOutput,
  failure: Refusal,
  annotations: READ,
});

export const listLootItemsAction = implement(listLootItemsContract, args => Effect.gen(function*() {
  const jobs = yield* LootItemReads;

  yield* requireOfficer(jobs);

  const [read, seasons] = yield* Effect.all([
    jobs.lootItems(args.filter === "needsSeason" ? "all" : args.filter, args.raid),
    jobs.seasons(),
  ], { concurrency: "unbounded" });

  const labels = jobs.words.seasonNames(seasons);
  const items = args.filter === "needsSeason" ? (labels === undefined ? [] : read.items.filter(item => item.season_id === null)) : read.items;

  return {
    revision: read.revision,
    seasons: seasons.map(season => ({ name: season.name, status: season.status })),
    items: items.slice(0, MAX_ITEMS).map(item => ({ itemId: item.item_id, name: item.name, quality: item.quality, status: item.status, season: item.season_id === null ? null : labels?.get(item.season_id) ?? null, boss: item.first_boss, raid: item.first_raid_id, line: jobs.words.itemLine(item, labels) })),
    more: Math.max(0, items.length - MAX_ITEMS),
  };
}));

const PrizedChoice = Schema.Literals(["add", "remove"]);

const ItemBatch = Schema.Array(ItemText).check(Schema.isMaxLength(40));

const EMPTY_ITEMS: readonly string[] = [];

const ReviewSeasonInput = Schema.Struct({
  name: SeasonName,
  items: ItemBatch.pipe(Schema.withDecodingDefaultKey(Effect.succeed(EMPTY_ITEMS))),
  allNeedingSeason: Schema.optionalKey(Schema.Boolean),
}).check(Schema.makeFilter(value => (value.items.length > 0) !== (value.allNeedingSeason === true)));

const SinglePrizedItemInput = Schema.Struct({
  item: ItemText,
  list: PrizedChoice.pipe(Schema.withDecodingDefaultKey(Effect.succeed("add" as const))),
});

const BatchReviewLootItemsInput = Schema.Struct({
  prized: ItemBatch.pipe(Schema.withDecodingDefaultKey(Effect.succeed(EMPTY_ITEMS))),
  ordinary: ItemBatch.pipe(Schema.withDecodingDefaultKey(Effect.succeed(EMPTY_ITEMS))),
  restOrdinary: Schema.optionalKey(Schema.Boolean),
  season: Schema.optionalKey(ReviewSeasonInput),
});

const ReviewLootItemsInput = Schema.Union([SinglePrizedItemInput, BatchReviewLootItemsInput]);

const ReviewSeasonParameters = Schema.Struct({
  name: SeasonName,
  items: Schema.optionalKey(ItemBatch),
  allNeedingSeason: Schema.optionalKey(Schema.Boolean),
});

const ReviewLootItemsParameters = Schema.Struct({
  item: Schema.optionalKey(ItemText.annotate({ description: "One item name or item id to add to or remove from the prized list. Use alone or with list; do not mix with prized, ordinary, restOrdinary or season." })),
  list: Schema.optionalKey(PrizedChoice.annotate({ description: "Only with item: add (default) to put the item on the prized list, or remove to take it off." })),
  prized: Schema.optionalKey(ItemBatch.annotate({ description: "Item names or item ids to mark prized in a batch review. Do not mix with item or list." })),
  ordinary: Schema.optionalKey(ItemBatch.annotate({ description: "Item names or item ids to mark ordinary in a batch review. Do not mix with item or list." })),
  restOrdinary: Schema.optionalKey(Schema.Boolean.annotate({ description: "true to mark every remaining unreviewed item ordinary after prized items are set. Do not mix with item or list." })),
  season: Schema.optionalKey(ReviewSeasonParameters.annotate({ description: "Set the loot season of items: give name and either items or allNeedingSeason true, not both. Do not mix with item or list." })),
});

export const REVIEW_LOOT_ITEMS_INVALID_MESSAGE = "Give either item (a name or item id) with optional list add or remove, or prized and ordinary as lists of item names or ids, restOrdinary true for the rest, or season with a name and either items or allNeedingSeason true (not both), without mixing the two forms. Nothing was changed.";

export const SinglePrizedItemOutput = Schema.Struct({
  outcome: Schema.Literal("saved"),
  item: Schema.String,
  list: PrizedChoice,
  revision: Schema.Int,
  message: Schema.String,
});

export const BatchReviewLootItemsOutput = Schema.Struct({
  outcome: Schema.Literal("saved"),
  changed: Schema.Int,
  notFound: Schema.Int,
  revision: Schema.Int,
  message: Schema.String,
});

const ReviewLootItemsOutput = Schema.Union([SinglePrizedItemOutput, BatchReviewLootItemsOutput]);

export interface LootItemReviewJobs extends OfficerCheck {
  readonly callKey: () => Operation<string>;
  readonly setPrized: (item: string, prized: boolean, callKey: string) => Operation<PrizedChange>;
  readonly lootItems: (filter: "unreviewed" | "all") => Operation<LootItemsRead>;
  readonly prizedRevision: () => Operation<number>;
  readonly checkSeasonRefs: (refs: readonly ItemRef[], callKey: string) => Operation<CheckItemRefsOutcome>;
  readonly reviewLootItems: (reviews: LootReviews, callKey: string) => Operation<ReviewLootItemsOutcome>;
  readonly mapItemSeason: (input: { readonly refs: readonly ItemRef[]; readonly season: string; readonly callKey: string; readonly onlyUnset?: boolean }) => Operation<MapItemSeasonOutcome>;
  readonly seasons: () => Operation<readonly SeasonRow[]>;
  readonly words: Pick<LootWords, "itemRef" | "prizedSaved" | "ambiguousItem" | "mapReply" | "mapRefusals">;
  readonly settle: (raidIds: readonly number[], callKey: string) => Operation<void>;
}

export class LootItemReview extends Context.Service<LootItemReview, LootItemReviewJobs>()("tiger/capabilities/LootItemReview") {}

export const reviewLootItemsContract = defineContract({
  name: "review_loot_items",
  description: "Add or remove one item on the prized loot list, mark loot items prized or ordinary after a raid, or set their loot season, like /officer loot prized. Use either the single-item form or the batch/season form; do not mix them. For one item, give item (a name or item id) and optional list add (default) or remove; the change applies from the next raid, because each raid freezes its list 30 minutes before the start. For a batch review, give prized and ordinary as lists of item names or item ids, and restOrdinary true to mark every item that is still unreviewed as ordinary after the prized ones are set. A new drop counts as ordinary until an officer decides, and a change applies from the next raid, never to the raid that is on. With more than one loot season, give season ({ name, items }) to set the season of items, or season ({ name, allNeedingSeason: true }) for every item that has no season yet (not both, like Set all on the prized page): an award that waited for the season books at once, in the saved order, unless that season is closed: then it goes to the officers as a conflict. Loot & Gear Officer or GM only.",
  access: LOOT_GEAR_OFFICER_ACCESS.review_loot_items,
  parameters: strictParameters(ReviewLootItemsParameters),
  chat: { arguments: "required", json: "plain", invalid: REVIEW_LOOT_ITEMS_INVALID_MESSAGE } as const satisfies Chat,
  input: ReviewLootItemsInput,
  decodeOptions: strictFields,
  output: ReviewLootItemsOutput,
  failure: Refusal,
  annotations: WRITE,
});

function formatReviewSaved(words: Pick<LootWords, "prizedSaved">, revision: number, changed: number, notFound: number, hasSeason: boolean): string {
  if (changed === 0 && notFound === 0) {
    return hasSeason ? "No unreviewed items to mark ordinary." : "No unreviewed items to mark ordinary. Nothing was changed.";
  }

  return `${words.prizedSaved(revision)}${notFound === 0 ? "" : ` ${notFound} item${notFound === 1 ? " was" : "s were"} not found. Ordinary items that nobody saw have no row to change.`}`;
}

function formatMapRefusal(words: Pick<LootWords, "mapRefusals">, outcome: "not_authorized" | "no_season", hasReview: boolean, message: string): string {
  return hasReview ? `${words.mapRefusals[outcome].replace(" Nothing was changed.", "")} The prized and ordinary changes were saved: ${message}` : words.mapRefusals[outcome];
}

function formatMapAmbiguous(words: Pick<LootWords, "ambiguousItem">, ambiguous: AmbiguousItem, hasReview: boolean, message: string): string {
  const base = words.ambiguousItem(ambiguous);

  return hasReview ? `${base.replace(" Nothing was changed.", "")} The prized and ordinary changes were saved: ${message}` : base;
}

export const reviewLootItemsAction = implement(reviewLootItemsContract, args => Effect.gen(function*() {
  const jobs = yield* LootItemReview;

  yield* requireOfficer(jobs);
  const key = `agent-${yield* jobs.callKey()}`;

  if ("item" in args) {
    const result = yield* jobs.setPrized(args.item, args.list === "add", key);

    if (result.outcome === "not_authorized") return yield* Effect.fail({ error: "Only the Loot & Gear Officer or the GM changes the prized list. Nothing was changed." });

    if (result.outcome === "not_found" || result.outcome === "ambiguous") return yield* Effect.fail({ error: result.text });

    return { outcome: "saved", item: args.item, list: args.list, revision: result.revision, message: `${args.list === "add" ? "The item is on the prized list." : "The item is off the prized list."} ${result.text}` } as const;
  }

  const { words } = jobs;
  const reviews: Array<LootReviews[number]> = [...args.prized.map(text => ({ ref: words.itemRef(text), status: "prized" as const })), ...args.ordinary.map(text => ({ ref: words.itemRef(text), status: "ordinary" as const }))];
  const hasReview = reviews.length > 0 || args.restOrdinary === true;
  const missingItems = "Give at least one item in prized or ordinary, restOrdinary true, or a season with items. Nothing was changed.";

  if (!hasReview && args.season === undefined) return yield* refuse(missingItems);

  const explicitSeasonRefs = args.season !== undefined && args.season.allNeedingSeason !== true
    ? args.season.items.map(text => words.itemRef(text))
    : undefined;

  if (hasReview && args.season !== undefined) {
    const seasonRefs = explicitSeasonRefs ?? (yield* jobs.lootItems("all")).items
      .filter(item => item.season_id === null)
      .map(item => (item.item_id === null ? { name: item.name } : { itemId: item.item_id }));

    const checked = yield* jobs.checkSeasonRefs(seasonRefs, key);

    if (checked.outcome === "not_authorized") return yield* Effect.fail({ error: "Only the Loot & Gear Officer or the GM reviews loot items. Nothing was changed." });

    if (checked.outcome === "ambiguous") return yield* Effect.fail({ error: words.ambiguousItem(checked.ambiguous) });
  }

  let changed = 0;
  let notFound = 0;
  let revision = 0;
  let message = "";
  let hasSavedReviewChanges = false;

  if (hasReview) {
    if (args.restOrdinary === true) {
      const namedIds = new Set<number | null | undefined>(reviews.map(review => review.ref.itemId));
      const namedNames = new Set(reviews.map(review => review.ref.name?.toLowerCase()));
      const unreviewed = (yield* jobs.lootItems("unreviewed")).items;

      for (const item of unreviewed) {
        if (!namedNames.has(item.name.toLowerCase()) && !namedIds.has(item.item_id)) {
          reviews.push({ ref: item.item_id === null ? { name: item.name } : { itemId: item.item_id }, status: "ordinary", onlyFrom: "unreviewed" });
        }
      }
    }

    const result = yield* jobs.reviewLootItems(reviews, key);

    if (result.outcome === "not_authorized") return yield* Effect.fail({ error: "Only the Loot & Gear Officer or the GM reviews loot items. Nothing was changed." });

    if (result.outcome === "ambiguous") return yield* Effect.fail({ error: words.ambiguousItem(result.ambiguous) });

    changed = result.value.changed;
    notFound = result.value.missing;
    revision = result.value.revision;
    hasSavedReviewChanges = changed > 0 || notFound > 0;
    message = formatReviewSaved(words, revision, changed, notFound, args.season !== undefined);
  }

  if (args.season !== undefined) {
    const { season } = args;
    const refs: ItemRef[] = [];

    if (season.allNeedingSeason === true) {
      for (const item of (yield* jobs.lootItems("all")).items) {
        if (item.season_id === null) refs.push(item.item_id === null ? { name: item.name } : { itemId: item.item_id });
      }
    } else {
      refs.push(...(explicitSeasonRefs ?? season.items.map(text => words.itemRef(text))));
    }

    const mapInput = season.allNeedingSeason === true ? { refs, season: season.name, callKey: key, onlyUnset: true } : { refs, season: season.name, callKey: key };
    const mapped = yield* jobs.mapItemSeason(mapInput);

    if (mapped.outcome === "ambiguous") return yield* Effect.fail({ error: formatMapAmbiguous(words, mapped.ambiguous, hasSavedReviewChanges, message) });

    if (mapped.outcome !== "ok") return yield* Effect.fail({ error: formatMapRefusal(words, mapped.outcome, hasSavedReviewChanges, message) });

    if (!hasReview) revision = mapped.revision ?? (yield* jobs.prizedRevision());

    const nothingToMap = mapped.replayed === true ? mapped.value.changed === 0 && mapped.value.missing === 0 : refs.length === 0;

    if (nothingToMap) return { outcome: "saved", changed, notFound, revision, message: `${message}${message === "" ? "" : " "}Every item has a season. Nothing was changed for seasons.` } as const;
    yield* jobs.settle(mapped.value.raidIds, key);
    const closed = mapped.replayed === true ? mapped.closed : (yield* jobs.seasons()).some(row => row.name === season.name && row.status === "closed");

    message = `${message}${message === "" ? "" : " "}${words.mapReply(season.name, mapped.value, closed)}`;
  }

  return { outcome: "saved", changed, notFound, revision, message } as const;
}));

export interface SeasonStarted {
  readonly outcome: StartSeasonOutcome["outcome"];
  readonly text: string;
  readonly from: string | null;
  readonly members: number;
}

export type LootSeasonShow = typeof SEASON_SHOW[number];

export interface LootSeasonJobs extends OfficerCheck {
  readonly seed: () => Operation<string>;
  readonly start: (name: string, seed: string) => Operation<SeasonStarted>;
  readonly reprint: (show: LootSeasonShow) => Operation<string>;
}

export class LootSeason extends Context.Service<LootSeason, LootSeasonJobs>()("tiger/capabilities/LootSeason") {}

const startLootSeasonContract = defineContract({
  name: "start_loot_season",
  description: "Start the loot season, like /officer loot season. With no season open, the GM draws the first turn order from a seed, once. With a season open, a new name opens the next season: no new draw, each ledger starts in the closing order with zero credit. Legendary lists also follow the new season's opening Prized Main Spec order while keeping existing ownership and chain progress. It waits (outcome waiting) while an award of the open season is pending. The same name as the open season is open_already. Set confirm true only after the officer said yes. The reply has the head line and a member explainer. To give the opening order of a ledger, give only show. To print one ledger again (prized, ordinary or offspec) or the explainer, give only show: it starts nothing.",
  access: LOOT_GEAR_OFFICER_ACCESS.start_loot_season,
  parameters: orderParameters(strictParameters(Schema.toType(StartLootSeasonInput))),
  chat: { arguments: "required", invalid: INVALID_START_LOOT_SEASON } as const satisfies Chat,
  input: StartLootSeasonInput,
  decodeOptions: strictFields,
  output: StartLootSeasonOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const startLootSeasonAction = implement(startLootSeasonContract, args => Effect.gen(function*() {
  const jobs = yield* LootSeason;

  yield* requireOfficer(jobs);

  if (args.show !== undefined) return { outcome: "shown", message: yield* jobs.reprint(args.show) } as const;

  return yield* whenApproved(args.confirm, args.name, {
    proposed: () => refuse(INVALID_START_LOOT_SEASON),
    approved: name => Effect.gen(function*() {
      const seed = yield* jobs.seed();
      const started = yield* jobs.start(name, seed);

      return yield* Match.value(started).pipe(
        Match.when({ outcome: "ok" }, current => Effect.succeed({ outcome: "started", season: name, from: current.from, membersInEachLedger: current.members, seed: current.from === null ? seed : null, message: current.text } as const)),
        Match.when({ outcome: "already_open" }, current => Effect.succeed({ outcome: "open_already", message: current.text } as const)),
        Match.when({ outcome: "waiting" }, current => Effect.succeed({ outcome: "waiting", message: current.text } as const)),
        Match.whenOr({ outcome: "not_gm" }, { outcome: "not_authorized" }, { outcome: "name_taken" }, current => refuse(current.text)),
        Match.exhaustive,
      );
    }),
  });
}));
