import type { Chat } from "./chat-tool.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { INCIDENT_KINDS } from "../stores/incident-kinds.ts";
import type { ClaimGroupName, Ledger } from "@tiger/core/quartermaster";
import { LOOT_GEAR_MEMBER_ACCESS, type LootGearMemberToolName } from "./loot-access.ts";
import { INTERNAL_READ_ANNOTATIONS, defineContract, strictFields } from "./contract.ts";
import { effectParameters, trimmedResult } from "./effect-parameters.ts";

const LEDGER_NAMES = ["ordinary", "prized", "offspec"] as const satisfies readonly Ledger[];

const CLAIM_GROUPS = ["main", "offspec", "qualified main", "recruit main", "qualified offspec", "recruit offspec"] as const satisfies readonly ClaimGroupName[];

export const GUIDE_SECTION_IDS = ["raiders", "loot-masters", "officers", "updates", "privacy", "faq"] as const;

const Group = Schema.Literals(CLAIM_GROUPS);

const Claim = Schema.Literals(["main", "offspec", "pass"]);

const Count = Schema.Finite;

export const NOT_ACTIVE = "This is for active members.";

export const UNKNOWN_WINNER = "No member on the loot lists has that name. Use a main character name or a display name.";

export const NOT_A_GUILD_MEMBER = "The loot addon downloads are for guild members.";

export const GEAR_MESSAGES = {
  not_authorized: "Only raid ranks have a BiS list.",
  missing_main: "The caller has no main character yet. They set one with /me character set.",
  invalid: "That spec does not look right.",
  not_found: "That is not found.",
  not_approved: "There is no approved BiS list for that spec yet. The Loot & Gear Officer adds them.",
  missing_raid: "That raid is not found.",
  raid_not_current: "That raid is not current.",
  raid_open: "The addon books the loot of a raid until it settles the raid, or for 6 hours after the raid end when no PC uploads.",
  addon_booked: "The addon already booked that item from that boss in that raid. Use manage_loot_incident for a correction.",
  target_not_eligible: "That member cannot get raid loot.",
  target_archived: "That member is not active now.",
  already_recorded: "Already recorded.",
  duplicate: "That member already has this item recorded for this raid.",
} as const;

const NotActive = Schema.Struct({ error: Schema.Literal(NOT_ACTIVE) });

const UnknownWinner = Schema.Struct({ error: Schema.Literals([NOT_ACTIVE, UNKNOWN_WINNER]) });

const NotAGuildMember = Schema.Struct({ error: Schema.Literals([NOT_ACTIVE, NOT_A_GUILD_MEMBER]) });

const GearRefusal = Schema.Struct({
  error: Schema.Literals([
    GEAR_MESSAGES.not_authorized, GEAR_MESSAGES.missing_main, GEAR_MESSAGES.invalid, GEAR_MESSAGES.not_found, GEAR_MESSAGES.not_approved, GEAR_MESSAGES.missing_raid,
    GEAR_MESSAGES.raid_not_current, GEAR_MESSAGES.raid_open, GEAR_MESSAGES.addon_booked, GEAR_MESSAGES.target_not_eligible, GEAR_MESSAGES.target_archived, GEAR_MESSAGES.already_recorded, GEAR_MESSAGES.duplicate,
  ]),
});

export type NotActive = typeof NotActive.Type;

export type UnknownWinner = typeof UnknownWinner.Type;

export type NotAGuildMember = typeof NotAGuildMember.Type;

export type GearRefusal = typeof GearRefusal.Type;

export const notActive: NotActive = { error: NOT_ACTIVE };

export const unknownWinner: UnknownWinner = { error: UNKNOWN_WINNER };

export const notAGuildMember: NotAGuildMember = { error: NOT_A_GUILD_MEMBER };

export const SEASON_NOT_STARTED = "The loot season has not started.";

const NoSeason = Schema.Struct({ season: Schema.Null, message: Schema.Literal(SEASON_NOT_STARTED) });

export type NoSeason = typeof NoSeason.Type;

export const noSeason: NoSeason = { season: null, message: SEASON_NOT_STARTED };

const nonEmptyCheck = Schema.isMinLength(1).annotate({ toJsonSchema: () => [{}, true] as const });

const Text = (max: number) => Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(trimmedResult, nonEmptyCheck, Schema.isMaxLength(max)), SchemaTransformation.trim()),
);

function defaulted<A extends string | number>(
  schema: Schema.Codec<A, A, never, never>,
  value: NoInfer<A>,
  summary: string,
) {
  return schema.annotate({ description: `${summary} Default ${value}.` }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));
}

const NO_ARGUMENTS = { arguments: "none" } as const satisfies Chat;

const NoInput = Schema.Record(Schema.String, Schema.Never);

const NO_PARAMETERS = effectParameters(NoInput, strictFields);

const MyLootLedger = Schema.Struct({ ledger: Schema.Literals(LEDGER_NAMES), credit: Schema.String, turn: Count, of: Count });

const MyLoot = Schema.Struct({
  season: Schema.String,
  qualified: Schema.Boolean,
  creditedRaids: Count,
  qualifiesAfterRaids: Count,
  ledgers: Schema.Array(MyLootLedger),
  note: Schema.optional(Schema.String),
});

const MyLootOutput = Schema.Union([NoSeason, MyLoot]);

export type MyLootOutput = typeof MyLootOutput.Type;

export const myLootContract = defineContract({
  name: "my_loot" satisfies LootGearMemberToolName,
  description: "Read the caller's own Quartermaster loot record, like /loot me. It gives the season, whether the caller is qualified for prized priority, the credited raids, and the credit and turn place in each ledger. A higher credit wins a contested item; the earlier turn breaks an exact tie. Only the caller's own record.",
  access: LOOT_GEAR_MEMBER_ACCESS.my_loot,
  parameters: NO_PARAMETERS,
  chat: NO_ARGUMENTS,
  decodeOptions: strictFields,
  input: NoInput,
  output: MyLootOutput,
  failure: NotActive,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const ItemInput = Schema.Struct({
  item: Text(100).annotate({ description: "The item name, for example Fixture Blade." }),
});

const LastAward = Schema.Struct({
  item: Schema.String,
  boss: Schema.String,
  raid: Schema.String,
  state: Schema.Literals(["delivered", "unallocated"]),
  group: Schema.NullOr(Group),
  ledger: Schema.NullOr(Schema.Literals(LEDGER_NAMES)),
  contested: Schema.Boolean,
  winner: Schema.NullOr(Schema.String),
  entries: Schema.Array(Schema.Struct({ name: Schema.String, claim: Claim, credit: Schema.NullOr(Schema.String), turn: Schema.NullOr(Count), reason: Schema.String })),
});

const LootItem = Schema.Struct({
  item: Schema.String,
  prized: Schema.Boolean,
  ifYouClaimNeed: Schema.NullOr(Schema.Struct({
    group: Group,
    ledger: Schema.Literals(LEDGER_NAMES),
    yourRecord: Schema.NullOr(Schema.Struct({ credit: Schema.String, turn: Count, of: Count })),
  })),
  lastAward: Schema.NullOr(LastAward),
  note: Schema.String,
});

export type LootItem = typeof LootItem.Type;

export const lootItemContract = defineContract({
  name: "loot_item" satisfies LootGearMemberToolName,
  description: "Read one item in the Quartermaster loot system, like /loot item and /loot why. It says whether the item is prized, the group and ledger that a Need claim in the game by the caller would use with the caller's credit and turn there, and the last award of the item with each claimant's claim and the reason. Give the item name. Members claim in the game (Need, Offspec or Pass in the addon's claim window); there is no plan ahead of time. The preview is not a result: the claims at the drop decide.",
  access: LOOT_GEAR_MEMBER_ACCESS.loot_item,
  parameters: effectParameters(ItemInput, strictFields),
  chat: { arguments: "required", invalid: "Give the item name." },
  decodeOptions: strictFields,
  input: ItemInput,
  output: LootItem,
  failure: NotActive,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const StandingsInput = Schema.Struct({
  ledger: defaulted(Schema.Literals(LEDGER_NAMES), "ordinary", "The list."),
});

const StandingRow = Schema.Struct({ position: Count, credit: Schema.String, turn: Count, wins: Count, qualified: Schema.Boolean, new: Schema.Boolean });

const ListedRow = Schema.Struct({ position: Count, name: Schema.String, credit: Schema.String, turn: Count, wins: Count, qualified: Schema.Boolean, new: Schema.Boolean });

const LootStandings = Schema.Struct({
  season: Schema.String,
  ledger: Schema.Literals(LEDGER_NAMES),
  members: Count,
  you: Schema.NullOr(StandingRow),
  rows: Schema.Array(ListedRow),
  note: Schema.String,
});

const LootStandingsOutput = Schema.Union([NoSeason, LootStandings]);

export type LootStandingsOutput = typeof LootStandingsOutput.Type;

export const lootStandingsContract = defineContract({
  name: "loot_standings" satisfies LootGearMemberToolName,
  description: "Read one loot list for every member, like /loot standings. Any member may read any member's place. Rows are in the order of a contested win: higher credit first, then the earlier turn. Each row has the main character name, the exact credit, the turn as a rank (1 is the earliest), the contested wins this season, qualified (prized priority) and new (no account yet, at the back with zero credit). The prized list puts the qualified members before the recruits. `you` is the caller's own row.",
  access: LOOT_GEAR_MEMBER_ACCESS.loot_standings,
  parameters: effectParameters(StandingsInput, strictFields),
  chat: { arguments: "required", invalid: "The ledger is ordinary, prized or offspec." },
  decodeOptions: strictFields,
  input: StandingsInput,
  output: LootStandingsOutput,
  failure: NotActive,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const DEFAULT_GUILD_LOOT_DAYS = 90;

const DEFAULT_GUILD_LOOT_LIMIT = 15;

const SeasonHistoryInput = Schema.Struct({
  member: Schema.optionalKey(Text(100).annotate({ description: "The winner: a main character name or a display name." })),
  item: Schema.optionalKey(Text(100).annotate({ description: "An item name." })),
  limit: defaulted(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })), 10, "How many awards."),
});

const GuildLootDays = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }));

const GuildLootLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }));

const GuildLootQuery = Schema.String.pipe(Schema.decodeTo(
  Schema.String.check(trimmedResult, Schema.isMaxCodePoints(120)),
  SchemaTransformation.trim(),
));

const GuildHistoryInput = Schema.Struct({
  scope: Schema.Literal("guild"),
  query: Schema.optionalKey(GuildLootQuery),
  days: GuildLootDays.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_GUILD_LOOT_DAYS))),
  limit: GuildLootLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_GUILD_LOOT_LIMIT))),
});

const HistoryInput = Schema.Union([SeasonHistoryInput, GuildHistoryInput]);

const HistoryParameters = Schema.Struct({
  member: SeasonHistoryInput.fields.member,
  item: SeasonHistoryInput.fields.item,
  limit: Schema.optionalKey(GuildLootLimit.annotate({ description: "How many rows. Default 10 (1 to 20) without scope; default 15 (1 to 40) with scope guild." })),
  scope: Schema.optionalKey(Schema.Literal("guild").annotate({ description: "Set to guild for guild-wide loot awards and Quartermaster drops. Leave out for the season's awards." })),
  query: Schema.optionalKey(Schema.String.annotate({ description: "With scope guild only: a name, item, boss or a few words to narrow the result." })),
  days: Schema.optionalKey(GuildLootDays.annotate({ description: "With scope guild only: the window, in days. Default 90." })),
});

const Award = Schema.Struct({
  date: Schema.String,
  raid: Schema.String,
  boss: Schema.String,
  item: Schema.String,
  winner: Schema.String,
  kind: Schema.Literals(["need", "prized", "offspec", "assigned", "free"]),
  ledger: Schema.NullOr(Schema.Literals(LEDGER_NAMES)),
  group: Schema.NullOr(Group),
  claimants: Count,
  creditChange: Schema.NullOr(Schema.String),
  reason: Schema.String,
  entries: Schema.Array(Schema.Struct({ name: Schema.String, claim: Claim, credit: Schema.NullOr(Schema.String), turn: Schema.NullOr(Count), reason: Schema.String })),
});

const LootHistory = Schema.Struct({ season: Schema.String, awards: Schema.Array(Award), note: Schema.String });

const GuildLootAward = Schema.Struct({
  item: Schema.String,
  character: Schema.NullOr(Schema.String),
  name: Schema.String,
  awarded_at: Schema.String,
  raid: Schema.String,
  discord: Schema.optional(Schema.String),
});

const GuildLootDropSchema = Schema.Struct({
  id: Schema.Int,
  boss: Schema.String,
  item: Schema.String,
  state: Schema.String,
  opened_at: Schema.String,
  winner: Schema.NullOr(Schema.String),
  claims: Schema.Int,
});

const GuildLootHistory = Schema.Struct({
  scope: Schema.Literal("guild"),
  asOf: Schema.String,
  awards: Schema.Array(GuildLootAward),
  drops: Schema.Array(GuildLootDropSchema),
  note: Schema.optional(Schema.String),
});

const LootHistoryOutput = Schema.Union([NoSeason, LootHistory, GuildLootHistory]);

export type GuildHistoryInput = typeof GuildHistoryInput.Type;

export type GuildLootAward = typeof GuildLootAward.Type;

export type GuildLootHistory = typeof GuildLootHistory.Type;

export type LootHistoryOutput = typeof LootHistoryOutput.Type;

export const lootHistoryContract = defineContract({
  name: "loot_history" satisfies LootGearMemberToolName,
  description: "Read the season's awards, like /loot history. Any member may read any member's awards. Each award has the date, raid, boss, item, winner (main character), kind (need, prized, offspec, assigned or free), the claimants (claim, credit and turn before, reason) and the credit change of the winner. Filter by winner (member: a main character or display name) and by item name. Bank, disenchant, undelivered and optional-run items are not in it. Set scope to \"guild\" for guild-wide loot awards and Quartermaster drops with state, claims and winner, filtered by optional query, days (1 to 365, default 90) and limit (1 to 40, default 15).",
  access: LOOT_GEAR_MEMBER_ACCESS.loot_history,
  parameters: effectParameters(HistoryParameters, strictFields),
  chat: { arguments: "required", invalid: "Give a member name, an item name and a limit of 1 to 20, nothing, or scope guild with optional query, days (1 to 365) and limit (1 to 40)." },
  decodeOptions: strictFields,
  input: HistoryInput,
  output: LootHistoryOutput,
  failure: UnknownWinner,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const PrizedLootList = Schema.Struct({
  version: Count,
  prized: Schema.Array(Schema.Struct({ name: Schema.String, itemId: Schema.NullOr(Count) })),
  note: Schema.String,
});

export type PrizedLootList = typeof PrizedLootList.Type;

export const prizedLootListContract = defineContract({
  name: "prized_loot_list" satisfies LootGearMemberToolName,
  description: "Read the published prized loot list with its version, like /loot prized. Legendary items (quality 5 and higher) are prized without a list entry. A change to the list applies from the next raid, because each raid freezes its list 30 minutes before the start. Anyone in the guild.",
  access: LOOT_GEAR_MEMBER_ACCESS.prized_loot_list,
  parameters: NO_PARAMETERS,
  chat: NO_ARGUMENTS,
  decodeOptions: strictFields,
  input: NoInput,
  output: PrizedLootList,
  failure: NotActive,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const GuideInput = Schema.Struct({
  section: Schema.optionalKey(Schema.Literals(GUIDE_SECTION_IDS).annotate({ description: "Guide section: raiders, loot-masters, officers, updates, privacy, or faq." })),
  query: Schema.optionalKey(Text(120).annotate({ description: "Keywords to search across the loot guide sections and topics." })),
});

const GuideTopic = Schema.Struct({ heading: Schema.String, text: Schema.String });

const GuideSection = Schema.Struct({
  id: Schema.Literals(GUIDE_SECTION_IDS),
  title: Schema.String,
  tab: Schema.String,
  summary: Schema.String,
  topics: Schema.Array(GuideTopic),
});

const GuideSummary = Schema.Struct({ id: Schema.Literals(GUIDE_SECTION_IDS), title: Schema.String, summary: Schema.String });

const GuideMatch = Schema.Struct({ id: Schema.Literals(GUIDE_SECTION_IDS), title: Schema.String, topics: Schema.Array(GuideTopic) });

const LootGuide = Schema.Struct({
  policyUrl: Schema.String,
  addonUrl: Schema.String,
  section: Schema.optional(Schema.NullOr(GuideSection)),
  matches: Schema.optional(Schema.Array(GuideMatch)),
  sections: Schema.optional(Schema.Array(GuideSummary)),
});

export type GuideSection = typeof GuideSection.Type;

export type LootGuide = typeof LootGuide.Type;

export const lootGuideContract = defineContract({
  name: "loot_guide" satisfies LootGearMemberToolName,
  description: "Read the Tiger Team addon guide, like /loot guide and /qm guide. It covers raider setup and claiming, loot master steps and proxy claims, officer tasks, addon updates, consent and privacy, and FAQ. Give section or query, or leave both out for the list of sections.",
  access: LOOT_GEAR_MEMBER_ACCESS.loot_guide,
  parameters: effectParameters(GuideInput, strictFields),
  chat: { arguments: "optional", invalid: "Give a valid section (raiders, loot-masters, officers, updates, privacy, faq) or a short query." },
  decodeOptions: strictFields,
  input: GuideInput,
  output: LootGuide,
  failure: Schema.Never,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const Build = Schema.Struct({ system: Schema.String, file: Schema.String, bytes: Count, url: Schema.String });

const Builds = Schema.Struct({ version: Schema.String, builds: Schema.Array(Build) });

export type Build = typeof Build.Type;

export type Builds = typeof Builds.Type;

const Unpublished = Schema.Struct({ published: Schema.Literal(false), page: Schema.String, message: Schema.String });

const Published = Schema.Struct({
  published: Schema.Literal(true),
  addonVersion: Schema.String,
  raiderInstaller: Schema.NullOr(Builds),
  raiderPage: Schema.String,
  note: Schema.String,
  officerUploader: Schema.optional(Builds),
  officerPage: Schema.optional(Schema.String),
});

const LootAddonDownloads = Schema.Union([Unpublished, Published]);

export type Published = typeof Published.Type;

export type LootAddonDownloads = typeof LootAddonDownloads.Type;

export const lootAddonDownloadsContract = defineContract({
  name: "loot_addon_downloads" satisfies LootGearMemberToolName,
  description: "Read the loot addon downloads. Like the /addon page and, for an officer or the GM, the /officers/addon page, it gives the addon and installer versions, the build for each system with its link, and the page to open. Raiders use the installer; only officers use the uploader. A download needs the Discord sign-in of the site. Any active member; the uploader builds show only for an officer or the GM.",
  access: LOOT_GEAR_MEMBER_ACCESS.loot_addon_downloads,
  parameters: NO_PARAMETERS,
  chat: NO_ARGUMENTS,
  decodeOptions: strictFields,
  input: NoInput,
  output: LootAddonDownloads,
  failure: NotAGuildMember,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const BisInput = Schema.Struct({
  spec: Schema.optionalKey(Text(40).annotate({ description: "The spec, for example holy, fury or beast mastery. Leave out for the caller's main." })),
  class: Schema.optionalKey(Text(20).annotate({ description: "The class, for example priest. Needed only when the spec fits two classes and the member named one." })),
});

const BisList = Schema.Struct({
  class: Schema.String,
  spec: Schema.String,
  phase: Schema.String,
  version: Count,
  items: Schema.Array(Schema.Struct({ slot: Schema.String, item: Schema.String, source: Schema.String, url: Schema.NullOr(Schema.String) })),
});

const BisLists = Schema.Struct({ lists: Schema.Array(BisList), truncated: Schema.Boolean });

export type BisLists = typeof BisLists.Type;

export const bisListContract = defineContract({
  name: "bis_list" satisfies LootGearMemberToolName,
  description: "Read the approved best-in-slot list for a spec, like /loot bis. Give spec (for example holy or fury) and, when the spec name fits two classes, class. Leave both out for the caller's main spec. Returns the lists by class and phase, each with its items by slot and where they come from. Only approved lists exist; a spec with none says so.",
  access: LOOT_GEAR_MEMBER_ACCESS.bis_list,
  parameters: effectParameters(BisInput, strictFields),
  chat: { arguments: "required", invalid: "Give a spec and optionally a class, both as short words." },
  decodeOptions: strictFields,
  input: BisInput,
  output: BisLists,
  failure: GearRefusal,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const AttendanceInput = Schema.Struct({
  limit: defaulted(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })), 10, "How many raids to list."),
});

const MyAttendance = Schema.Struct({
  recorded: Count,
  totals: Schema.Record(Schema.String, Count),
  raids: Schema.Array(Schema.Struct({ raid: Count, title: Schema.String, starts_at: Schema.String, status: Schema.String, minutes: Schema.NullOr(Count) })),
  basis: Schema.String,
});

export type MyAttendance = typeof MyAttendance.Type;

export const myAttendanceContract = defineContract({
  name: "my_attendance" satisfies LootGearMemberToolName,
  description: "Read the caller's own recorded raid attendance, newest first. Each row has raid, date and status (present, late, left_early, no_show, reserve_unused, excused) with minutes when known, and the totals. Only raids where an officer recorded the caller are listed. Only the caller's own record; other members' attendance is not available.",
  access: LOOT_GEAR_MEMBER_ACCESS.my_attendance,
  parameters: effectParameters(AttendanceInput, strictFields),
  chat: { arguments: "optional", invalid: "Give an optional limit from 1 to 30." },
  decodeOptions: strictFields,
  input: AttendanceInput,
  output: MyAttendance,
  failure: NotActive,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

const MyLootIncidents = Schema.Struct({
  incidents: Schema.Array(Schema.Struct({
    id: Count,
    kind: Schema.Literals(INCIDENT_KINDS),
    item: Schema.String,
    from: Schema.NullOr(Schema.String),
    to: Schema.NullOr(Schema.String),
    summary: Schema.String,
    recordedAt: Schema.String,
    resolution: Schema.NullOr(Schema.String),
    resolvedAt: Schema.NullOr(Schema.String),
    line: Schema.String,
  })),
  basis: Schema.String,
});

export type MyLootIncidents = typeof MyLootIncidents.Type;

export const myLootIncidentsContract = defineContract({
  name: "my_loot_incidents" satisfies LootGearMemberToolName,
  description: "Read the loot incidents about the caller, like /loot incidents. Officers or the settlement recorded each one: a wrong delivery, a correction, an item not delivered or an award not booked, with what happened and the resolution. An incident changes nobody's credit or turn. Only incidents where the caller is the from or the to player.",
  access: LOOT_GEAR_MEMBER_ACCESS.my_loot_incidents,
  parameters: NO_PARAMETERS,
  chat: NO_ARGUMENTS,
  decodeOptions: strictFields,
  input: NoInput,
  output: MyLootIncidents,
  failure: NotActive,
  annotations: INTERNAL_READ_ANNOTATIONS,
});
