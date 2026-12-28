import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ISO_DATETIME_OFFSET_PATTERN, nonNegativeInt } from "../schema.ts";
import { publicRosterSchema } from "./public-roster.ts";

const publicProgressBossSchema = Schema.Struct({
  boss: Schema.String,
  position: Schema.Finite,
  status: Schema.Literal("killed"),
  pulls: Schema.Finite,
  killed_at: Schema.NullOr(Schema.String),
});

const publicProgressRaidSchema = Schema.Struct({
  id: Schema.Finite,
  starts_at: Schema.String,
  ends_at: Schema.String,
  instance: Schema.String,
  status: Schema.Literal("done"),
  bosses: Schema.Array(publicProgressBossSchema),
});

const publicProgressSchema = Schema.Struct({
  raids: Schema.Array(publicProgressRaidSchema),
});

const publicLootEntrySchema = Schema.Struct({
  item_id: Schema.NullOr(Schema.Finite),
  item_name: Schema.String,
  boss: Schema.NullOr(Schema.String),
  character_first_name: Schema.String,
  character_last_name: Schema.String,
  raid_date: Schema.String.check(Schema.isPattern(ISO_DATETIME_OFFSET_PATTERN)),
  reason: Schema.NullOr(Schema.String),
  kind: Schema.NullOr(Schema.Literals(["need", "offspec", "prized", "assigned"])).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});

const publicLootSchema = Schema.Struct({
  loot: Schema.Array(publicLootEntrySchema),
});

const publicPrizedItemSchema = Schema.Struct({
  item_id: Schema.NullOr(Schema.Int),
  name: Schema.String,
  season: Schema.optional(Schema.NullOr(Schema.String)),
});

const publicPrizedSchema = Schema.Struct({
  revision: nonNegativeInt,
  prized: Schema.Array(publicPrizedItemSchema),
});

export const publicFeeds = {
  roster: { path: "/public/roster.json", schema: publicRosterSchema },
  progress: { path: "/public/progress.json", schema: publicProgressSchema },
  loot: { path: "/public/loot.json", schema: publicLootSchema },
  prized: { path: "/public/prized.json", schema: publicPrizedSchema },
} as const;

export type PublicProgress = typeof publicProgressSchema.Type;

export type PublicLoot = typeof publicLootSchema.Type;

export type PublicPrized = typeof publicPrizedSchema.Type;
