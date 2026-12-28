import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { cardSchema } from "./card-schema.ts";

const noMentionOrFence = Schema.makeFilter((value: string) => !/<@|@everyone|@here|\x60\x60\x60/iu.test(value));

const noNewline = Schema.makeFilter((value: string) => !/[\r\n]/u.test(value));

export function trimmedText(max: number, singleLine = false) {
  const checked = singleLine
    ? Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max), noMentionOrFence, noNewline)
    : Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max), noMentionOrFence);

  return Schema.String.pipe(Schema.decodeTo(checked, SchemaTransformation.trim()));
}

const text = trimmedText(1024);

export const discordTitle = trimmedText(80, true);

const prose = Schema.Struct({ title: discordTitle, text });

const metric = Schema.Struct({ label: trimmedText(24, true), value: trimmedText(12, true) });

const step = Schema.Struct({ label: trimmedText(24, true), value: trimmedText(100, true) });

const components = {
  Section: { props: prose, strict: true },
  Recommendation: { props: prose, strict: true },
  Details: { props: prose, strict: true },
  Draft: { props: Schema.Struct({ title: discordTitle, text: trimmedText(1020) }), strict: true },
  Metrics: { props: Schema.Struct({ title: discordTitle, rows: Schema.Array(metric).check(Schema.isMinLength(1), Schema.isMaxLength(4)) }), strict: true },
  Agenda: { props: Schema.Struct({ title: discordTitle, rows: Schema.Array(step).check(Schema.isMinLength(1), Schema.isMaxLength(6)) }), strict: true },
  Comparison: {
    props: Schema.Struct({
      title: discordTitle,
      options: Schema.Array(Schema.Struct({
        label: trimmedText(50, true), benefit: trimmedText(80, true), drawback: trimmedText(80, true),
      })).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
    }),
    strict: true,
  },
  Checklist: { props: Schema.Struct({ title: discordTitle, items: Schema.Array(trimmedText(96, true)).check(Schema.isMinLength(1), Schema.isMaxLength(10)) }), strict: true },
} as const;

export const discordCards = cardSchema.createCatalog({ components });

function block<T extends keyof typeof components, P extends Schema.Top>(type: T, props: P) {
  return Schema.Struct({ type: Schema.Literal(type), props });
}

export const discordBlock = Schema.Union([
  block("Section", components.Section.props),
  block("Recommendation", components.Recommendation.props),
  block("Details", components.Details.props),
  block("Draft", components.Draft.props),
  block("Metrics", components.Metrics.props),
  block("Agenda", components.Agenda.props),
  block("Comparison", components.Comparison.props),
  block("Checklist", components.Checklist.props),
]);

export const discordPlan = Schema.Struct({
  title: discordTitle,
  blocks: Schema.Array(discordBlock).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});

export type DiscordPlan = typeof discordPlan.Type;
