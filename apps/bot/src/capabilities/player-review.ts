import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { implement, type Operation } from "./contract.ts";
import { trimmedCodePoints } from "./effect-parameters.ts";
import { FIGHT_NUMBER_RANGE } from "./log-kinds.ts";
import { Amount, Maybe, LogFailure, ReadStatus, UNTRUSTED } from "./log-results.ts";
import { RaidId } from "./raid-common.ts";
import { PlanRead } from "./strategy-read.ts";
import { logContract, reportReader, type LogRead, type LogRefusal } from "./warcraftlogs.ts";

const Text = Schema.String;

const CONSUMABLE_KINDS = ["flask", "elixir", "food", "potion", "rune", "drums", "engineering", "scroll", "health"] as const;

const Kind = Schema.Literals(CONSUMABLE_KINDS);

const Role = Schema.Literals(["damage", "healer", "tank"]);

const Source = Schema.Literals(["public", "raid", "link"]);

const Pair = Schema.Struct({ you: Maybe, ref: Maybe });

export const Consumable = Schema.Struct({ name: Text, kind: Kind, uses: Maybe, at: Schema.NullOr(Schema.Array(Amount)), uptimePct: Maybe, atPull: Schema.Boolean });

export const Missing = Schema.Struct({ name: Text, kind: Kind, usedBy: Schema.Int, of: Schema.Int, uptimePct: Maybe, uses: Maybe });

const Weapon = Schema.NullOr(Schema.Struct({ mainHand: Schema.NullOr(Text), offHand: Schema.NullOr(Text) }));

export const BuffWindow = Schema.Struct({
  name: Text, at: Amount, seconds: Amount, perSecond: Maybe, restPerSecond: Maybe,
  casts: Schema.NullOr(Schema.Array(Schema.Struct({ ability: Text, n: Schema.Int }))),
  with: Schema.Array(Text), inExecute: Schema.NullOr(Schema.Boolean),
});

export const Numbers = Schema.Struct({
  dps: Amount, dpsWhileAlive: Maybe, itemLevel: Maybe, activePct: Maybe,
  longestIdle: Schema.NullOr(Schema.Array(Schema.Struct({ at: Amount, seconds: Amount }))),
  diedAt: Maybe, deadSeconds: Maybe, petPct: Maybe,
  targets: Schema.NullOr(Schema.Array(Schema.Struct({ name: Text, sharePct: Amount }))),
  switches: Schema.NullOr(Schema.Struct({ count: Amount, averageSeconds: Maybe })),
  executeAt: Maybe,
});

export const AbilityLine = Schema.Struct({ ability: Text, sharePct: Pair, perMinute: Pair, critPct: Pair, missPct: Pair, glancePct: Pair });

export const BuffLine = Schema.Struct({ name: Text, kind: Schema.Literals(["self", "unknown"]), you: Maybe, ref: Maybe });

export const DebuffLine = Schema.Struct({ name: Text, you: Maybe, ref: Maybe });

const Uses = Schema.Struct({ uses: Maybe, firstAt: Maybe });

export const CooldownLine = Schema.Struct({ name: Text, you: Uses, ref: Uses });

export const Gap = Schema.Struct({
  area: Schema.Literals(["dead", "idle", "ability", "switching", "cooldown", "potion", "consumable", "buff", "debuff", "miss", "mana", "overheal", "critical", "crushing", "taken"]),
  what: Text, you: Maybe, ref: Maybe, damagePerSecond: Maybe,
});

export const Reference = Schema.Struct({
  alikePct: Maybe, label: Text, from: Source, report: Schema.NullOr(Text), dps: Schema.optionalKey(Amount), aheadPct: Schema.optionalKey(Maybe), percentile: Schema.optionalKey(Maybe), seconds: Amount, itemLevel: Maybe,
  externals: Schema.NullOr(Schema.Array(Text)), consumables: Schema.NullOr(Schema.Array(Consumable)), windows: Schema.NullOr(Schema.Array(BuffWindow)),
});

const Spent = { diedAt: Maybe, deadSeconds: Maybe, itemLevel: Maybe, activePct: Maybe };

export const Mana = Schema.Struct({ endPct: Maybe, lowPct: Amount, lowAt: Amount, under20At: Maybe, secondsUnder20: Maybe, spent: Maybe });

export const HealerNumbers = Schema.Struct({
  ...Spent, hps: Maybe, hpsWhileAlive: Maybe, overhealPct: Maybe, onTanksPct: Maybe, dispelCasts: Maybe,
  mana: Schema.NullOr(Mana),
  firstPotion: Schema.NullOr(Schema.Struct({ name: Text, at: Amount, manaPct: Maybe })),
});

export const SpellLine = Schema.Struct({ ability: Text, id: Schema.Int, manaCost: Maybe, sharePct: Pair, perMinute: Pair, healPerCast: Pair, overhealPct: Pair, healPerMana: Pair });

export const TankNumbers = Schema.Struct({
  ...Spent, dps: Amount, tankSeconds: Maybe, tankPct: Maybe, takenPerSecond: Maybe, meleePct: Maybe,
  dodgePct: Maybe, parryPct: Maybe, missPct: Maybe, blockPct: Maybe, crits: Maybe, critPct: Maybe, crushPct: Maybe,
});

export const CastLine = Schema.Struct({ ability: Text, perMinute: Pair });

export const IncomingLine = Schema.Struct({ ability: Text, melee: Schema.Boolean, sharePct: Pair, perSecond: Pair });

export const DeathWindow = Schema.Struct({
  at: Amount,
  hits: Schema.Array(Schema.Struct({ secondsBefore: Amount, ability: Text, amount: Amount, healthPct: Maybe, kind: Schema.NullOr(Schema.Literals(["critical", "crushing", "blocked", "dodge", "parry", "miss"])) })),
  defensives: Schema.Array(Schema.Struct({ name: Text, up: Schema.NullOr(Schema.Boolean), usedBefore: Maybe })),
});

const Effected = { max: Maybe, effect: Schema.NullOr(Text) };

const Worn = Schema.NullOr(Schema.Struct({ enchant: Schema.NullOr(Text), temporary: Schema.NullOr(Text) }));

export const Build = Schema.Struct({
  spec: Schema.NullOr(Text),
  talents: Schema.NullOr(Schema.Array(Schema.Struct({ talent: Text, rank: Amount, ...Effected }))),
  unknownTalents: Schema.Array(Amount),
  stats: Schema.NullOr(Schema.Struct({ strength: Maybe, agility: Maybe, stamina: Maybe, intellect: Maybe, spirit: Maybe, armor: Maybe, critMelee: Maybe, critRanged: Maybe, critSpell: Maybe })),
  mainHand: Worn,
  offHand: Worn,
  unenchanted: Schema.NullOr(Schema.Array(Text)),
});

export const TalentDifference = Schema.Struct({ talent: Text, you: Amount, references: Schema.Array(Amount), ...Effected });

export const EnemyAbility = Schema.Struct({ ability: Text, spell: Maybe, casts: Maybe, firstAt: Schema.Array(Amount), usualGap: Maybe, raidDamage: Maybe, hitsOnYou: Maybe, damageOnYou: Maybe });

export const Add = Schema.Struct({ name: Text, count: Schema.Int, firstHitAt: Maybe, died: Maybe, shortestLived: Maybe, longestLived: Maybe, aliveAtEnd: Maybe });

export const BossGuide = Schema.Struct({
  boss: Text, checkedOn: Text,
  sources: Schema.Array(Schema.Struct({ name: Text, url: Text, updatedOn: Schema.optionalKey(Text) })),
  abilities: Schema.Array(Schema.Struct({ name: Text, does: Text, jobs: Schema.optionalKey(Schema.Struct({ tank: Schema.optionalKey(Text), healer: Schema.optionalKey(Text), damage: Schema.optionalKey(Text) })), disputed: Schema.optionalKey(Text) })),
});

export const Fight = Schema.Struct({
  guide: Schema.NullOr(BossGuide),
  abilities: Schema.Array(EnemyAbility),
  adds: Schema.NullOr(Schema.Array(Add)),
  plan: Schema.NullOr(PlanRead),
});

export const Fact = Schema.Struct({ at: Amount, seconds: Maybe, what: Text, value: Maybe, link: Text });

const listed = <Row extends Schema.Top>(row: Row) => Schema.NullOr(Schema.Struct({ rows: Schema.Array(row), found: Schema.Int, readTo: Maybe }));

export const Moment = Schema.Struct({
  fight: Schema.Int, boss: Text, kill: Schema.Boolean, seconds: Amount, from: Amount, to: Amount,
  casts: listed(Schema.Struct({ at: Amount, ability: Text, target: Schema.NullOr(Text), manaPct: Maybe })),
  buffs: listed(Schema.Struct({ at: Amount, buff: Text, change: Schema.Literals(["gained", "lost"]) })),
  taken: listed(Schema.Struct({ at: Amount, enemy: Schema.NullOr(Text), ability: Text, amount: Amount, healthPct: Maybe })),
  enemyCasts: listed(Schema.Struct({ at: Amount, enemy: Schema.NullOr(Text), ability: Text, starts: Schema.Boolean })),
  deaths: Schema.NullOr(Schema.Array(Schema.Struct({ at: Amount, by: Schema.NullOr(Text) }))),
  output: Schema.NullOr(Schema.Struct({ measures: Schema.Literals(["damage done", "healing done", "damage taken"]), perSecond: Amount, restPerSecond: Maybe })),
  reference: Schema.NullOr(Schema.Struct({ label: Text, report: Schema.NullOr(Text), casts: Schema.Array(Schema.Struct({ at: Amount, ability: Text })) })),
  abilities: Schema.Array(EnemyAbility),
  guide: Schema.NullOr(BossGuide),
});

const Fought = {
  fight: Schema.Int, boss: Text, kill: Schema.Boolean, seconds: Amount,
  references: Schema.Array(Reference),
  buffs: Schema.NullOr(Schema.Array(BuffLine)),
  cooldowns: Schema.NullOr(Schema.Array(CooldownLine)),
  consumables: Schema.Struct({
    seen: Schema.NullOr(Schema.Array(Consumable)), missing: Schema.NullOr(Schema.Array(Missing)),
    potionUses: Maybe, potionsPossible: Schema.NullOr(Schema.Int), weaponEnchant: Weapon, referencesWithWeaponEnchant: Maybe,
  }),
  windows: Schema.NullOr(Schema.Array(BuffWindow)),
  gaps: Schema.Array(Gap),
  moments: Schema.Array(Fact),
  build: Schema.NullOr(Build),
  talentDifferences: Schema.NullOr(Schema.Array(TalentDifference)),
  buildAlikePct: Maybe,
  fightContext: Schema.NullOr(Fight),
};

const DamageBreakdown = Schema.Struct({
  role: Schema.Literal("damage"), ...Fought,
  percentile: Maybe,
  you: Numbers, reference: Schema.NullOr(Numbers),
  abilities: Schema.Array(AbilityLine),
  debuffs: Schema.NullOr(Schema.Array(DebuffLine)),
});

const HealerBreakdown = Schema.Struct({
  role: Schema.Literal("healer"), ...Fought,
  you: HealerNumbers, reference: Schema.NullOr(HealerNumbers),
  spells: Schema.NullOr(Schema.Array(SpellLine)),
});

const TankBreakdown = Schema.Struct({
  role: Schema.Literal("tank"), ...Fought,
  you: TankNumbers, reference: Schema.NullOr(TankNumbers),
  casts: Schema.NullOr(Schema.Array(CastLine)),
  debuffs: Schema.NullOr(Schema.Array(DebuffLine)),
  incoming: Schema.NullOr(Schema.Array(IncomingLine)),
  deaths: Schema.NullOr(Schema.Array(DeathWindow)),
});

export const Breakdown = Schema.Union([DamageBreakdown, HealerBreakdown, TankBreakdown]);

const Lined = { fight: Schema.Int, boss: Text, seconds: Amount, spec: Schema.NullOr(Text), activePct: Maybe, diedAt: Maybe };

export const NightLine = Schema.Union([
  Schema.Struct({ role: Schema.Literal("damage"), ...Lined, dps: Amount, percentile: Maybe, reference: Schema.NullOr(Schema.Struct({ dps: Amount, from: Source, aheadPct: Maybe })) }),
  Schema.Struct({ role: Schema.Literal("healer"), ...Lined, hps: Maybe, overhealPct: Maybe }),
  Schema.Struct({ role: Schema.Literal("tank"), ...Lined, dps: Amount }),
]);

export const ReviewedPlayer = Schema.Struct({
  name: Text, class: Text, spec: Schema.NullOr(Text), role: Role,
  moment: Schema.optional(Moment),
  fights: Schema.optional(Schema.Array(NightLine)),
  mostToGain: Schema.optional(Schema.Array(Schema.Union([Schema.Struct({ boss: Text, damagePerSecond: Amount }), Schema.Struct({ boss: Text, diedAt: Amount }), Schema.Struct({ boss: Text, percentile: Amount })]))),
  breakdown: Schema.optional(Breakdown),
});

export const PlayerReview = Schema.Struct({
  raid: Schema.Int, report: Text, scope: Schema.Literals(["night", "boss"]), raidHours: Amount, bossPulls: Schema.Int,
  players: Schema.Array(ReviewedPlayer),
});

export type Consumable = typeof Consumable.Type;

export type ConsumableKind = typeof Kind.Type;

export type Missing = typeof Missing.Type;

export type BuffWindow = typeof BuffWindow.Type;

export type Numbers = typeof Numbers.Type;

export type AbilityLine = typeof AbilityLine.Type;

export type BuffLine = typeof BuffLine.Type;

export type DebuffLine = typeof DebuffLine.Type;

export type CooldownLine = typeof CooldownLine.Type;

export type Gap = typeof Gap.Type;

export type Reference = typeof Reference.Type;

export type Breakdown = typeof Breakdown.Type;

export type NightLine = typeof NightLine.Type;

export type Mana = typeof Mana.Type;

export type HealerNumbers = typeof HealerNumbers.Type;

export type SpellLine = typeof SpellLine.Type;

export type TankNumbers = typeof TankNumbers.Type;

export type CastLine = typeof CastLine.Type;

export type IncomingLine = typeof IncomingLine.Type;

export type DeathWindow = typeof DeathWindow.Type;

export type ReviewedPlayer = typeof ReviewedPlayer.Type;

export type Build = typeof Build.Type;

export type TalentDifference = typeof TalentDifference.Type;

export type EnemyAbility = typeof EnemyAbility.Type;

export type Add = typeof Add.Type;

export type Fight = typeof Fight.Type;

export type BossGuide = typeof BossGuide.Type;

export type Fact = typeof Fact.Type;

export type Moment = typeof Moment.Type;

export type PlayerReview = typeof PlayerReview.Type;

export type ReviewRole = typeof Role.Type;

export interface ReviewRequest {
  readonly player: string | undefined;
  readonly boss: string | undefined;
  readonly fight: number | undefined;
  readonly compareWith: string | undefined;
  readonly parse: number | undefined;
  readonly window: Window | null;
}

export interface Window {
  readonly from: number;
  readonly to: number;
}

export interface PlayerReviewJobs {
  readonly refusal: () => Operation<LogRefusal | null>;
  readonly pick: (raid: number | undefined) => Operation<number | null>;
  readonly review: (raid: number, request: ReviewRequest) => Operation<LogRead<PlayerReview>>;
}

export class PlayerReviews extends Context.Service<PlayerReviews, PlayerReviewJobs>()("tiger/capabilities/PlayerReviews") {}

const MOMENT_SECONDS = 90;

const Second = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_600 }));

const ReviewInput = Schema.Struct({
  player: Schema.optionalKey(trimmedCodePoints(1, 40)),
  raid: Schema.optionalKey(RaidId),
  boss: Schema.optionalKey(trimmedCodePoints(1, 60)),
  fight: Schema.optionalKey(Schema.Int.check(Schema.isBetween(FIGHT_NUMBER_RANGE))),
  compareWith: Schema.optionalKey(trimmedCodePoints(8, 300)),
  parse: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 }))),
  from: Schema.optionalKey(Second),
  to: Schema.optionalKey(Second),
}).check(Schema.makeFilter(input => input.from === undefined && input.to === undefined
  || input.from !== undefined && input.to !== undefined && input.to > input.from && input.to - input.from <= MOMENT_SECONDS && (input.boss !== undefined || input.fight !== undefined)));

const ReviewReply = Schema.Union([LogFailure, Schema.Struct({ status: ReadStatus, ...PlayerReview.fields, notes: Schema.Array(Text), untrusted: Schema.Literal(UNTRUSTED) })]);

const reviewContract = logContract({
  name: "review_player",
  description: "Coach one damage dealer, healer or tank from a raid's Warcraft Logs, compared with strong players of the same class and spec: rotation, healing and mana, damage taken and survival, buffs, consumables, cooldowns, deaths. Without boss: every boss kill of the night. With boss or fight: the full breakdown. compareWith takes a pasted report link. parse compares a damage dealer with players who parse near that number, for example 60. from and to (whole seconds into the fight, at most 90 apart, with boss or fight) give one moment instead: every cast, buff, hit and enemy cast in that window. Use it for each follow-up about a time in a fight. Defaults to your own characters and the latest logged raid. Any member, any chat or DM.",
  input: ReviewInput,
  invalid: "Give optional player, raid, boss, fight, compareWith (a pasted report link) and parse (1 to 99). from and to go together, with boss or fight, whole seconds, to after from and at most 90 seconds apart. Nothing was read.",
  output: ReviewReply,
});

const readReviewReply = reportReader(ReviewReply);

export const reviewPlayerAction = implement(reviewContract, args => Effect.gen(function*() {
  const reviews = yield* PlayerReviews;
  const refused = yield* reviews.refusal();

  if (refused !== null) return yield* Effect.fail(refused);
  const raid = yield* reviews.pick(args.raid);

  const window = args.from === undefined || args.to === undefined ? null : { from: args.from, to: args.to };

  return yield* readReviewReply(raid, picked => reviews.review(picked, { player: args.player, boss: args.boss, fight: args.fight, compareWith: args.compareWith, parse: args.parse, window }));
}));
