import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { cardSchema } from "./card-schema.ts";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const names = Schema.Array(Schema.String);

const group = Schema.Struct({
  group: count, count, capacity: count, healers: count, provided: names, warlock: Schema.Boolean,
});

const report = Schema.Struct({
  title: Schema.String, size: count, filled: count, tanks: count, healers: count, damage: count,
  reserves: count, away: names, withdrawn: names, provided: names, groups: Schema.Array(group),
});

const comparison = Schema.Struct({ before: Schema.Array(group), after: Schema.Array(group) });

const trimmedRange = (min: number, max: number) => Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.isMinLength(min).annotate({ toJsonSchema: () => [{ minLength: min }, true] as const }),
      Schema.isMaxLength(max),
    ),
    SchemaTransformation.trim(),
  ),
);

const heading = trimmedRange(1, 70);

const groupNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8));

const lines = Schema.Array(trimmedRange(1, 160)).check(Schema.isMinLength(1), Schema.isMaxLength(6));

const components = {
  Metrics: Schema.Struct({ title: heading, metrics: Schema.Array(Schema.Literals(["open", "filled", "tanks", "healers", "damage", "reserves", "away", "withdrawn"])).check(Schema.isMinLength(1), Schema.isMaxLength(4)) }),
  Groups: Schema.Struct({ title: heading, groups: Schema.Array(groupNumber).check(Schema.isMaxLength(8)) }),
  Players: Schema.Struct({ title: heading, ids: Schema.Array(positiveInt).check(Schema.isMinLength(1), Schema.isMaxLength(12)) }),
  Buffs: Schema.Struct({ title: heading, group: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(8)), show: Schema.Literals(["missing", "provided"]) }),
  Checklist: Schema.Struct({ title: heading, items: lines }),
  Options: Schema.Struct({
    title: heading,
    choices: Schema.Array(Schema.Struct({
      label: trimmedRange(1, 60), tradeoff: trimmedRange(1, 160),
    })).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  }),
  Note: Schema.Struct({ title: heading, text: trimmedRange(1, 400) }),
} as const;

export const reportPlan = Schema.Array(Schema.Union([
  Schema.Struct({ type: Schema.Literal("Metrics"), props: components.Metrics }),
  Schema.Struct({ type: Schema.Literal("Groups"), props: components.Groups }),
  Schema.Struct({ type: Schema.Literal("Players"), props: components.Players }),
  Schema.Struct({ type: Schema.Literal("Buffs"), props: components.Buffs }),
  Schema.Struct({ type: Schema.Literal("Checklist"), props: components.Checklist }),
  Schema.Struct({ type: Schema.Literal("Options"), props: components.Options }),
  Schema.Struct({ type: Schema.Literal("Note"), props: components.Note }),
])).check(Schema.isMaxLength(6));

export const reportSections = Schema.Array(Schema.Struct({
  type: Schema.Literals(["Metrics", "Groups", "Players", "Buffs", "Checklist", "Options", "Note"]),
  title: heading,
  rows: Schema.Array(Schema.Struct({ label: Schema.String.check(Schema.isMaxLength(400)), value: Schema.String.check(Schema.isMaxLength(160)) })).check(Schema.isMaxLength(24)),
})).check(Schema.isMaxLength(6));

export type ReportSections = typeof reportSections.Type;

export const rosterCards = cardSchema.createCatalog({ components: {
  Metrics: { props: components.Metrics, strict: true },
  Groups: { props: components.Groups, strict: true },
  Players: { props: components.Players, strict: true },
  Buffs: { props: components.Buffs, strict: true },
  Checklist: { props: components.Checklist, strict: true },
  Options: { props: components.Options, strict: true },
  Note: { props: components.Note, strict: true },
  RosterProposal: { props: Schema.Struct({
    report, confirmed: Schema.Boolean, seats: Schema.Array(Schema.Struct({
      name: Schema.String, role: Schema.String, group: Schema.NullOr(count),
    })),
  }), strict: false },
  AddonSync: { props: Schema.Struct({
    title: Schema.String, confirmedAt: Schema.String, receivedAt: Schema.NullOr(Schema.String),
    state: Schema.Literals(["ungrouped", "unlinked", "changed", "pending", "received"]),
  }), strict: false },
  RaidReadiness: { props: report, strict: false },
  GroupComparison: { props: comparison, strict: false },
} });

export function cardProps<T extends keyof typeof rosterCards.data.components>(
  type: T, props: (typeof rosterCards.data.components)[T]["props"]["Type"],
) {
  if (!rosterCards.validate({ type, props }).success) throw new Error("Could not read this roster.");

  return props;
}
