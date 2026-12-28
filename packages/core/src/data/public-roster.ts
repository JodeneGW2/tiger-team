import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { nonNegativeInt } from "../schema.ts";
import { CHARACTER_CLASSES } from "./character-classes.ts";
import { CREWS } from "./crews.ts";
import { SEAT_ROLES } from "./seat-board.ts";

const roleSchema = Schema.Literals(SEAT_ROLES);

const classSlugSchema = Schema.Literals(CHARACTER_CLASSES);

const crewSlugSchema = Schema.Literals(CREWS);

const publicRosterCharacterSchema = Schema.Struct({
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  crew: Schema.optional(Schema.NullOr(crewSlugSchema)),
  first_name: Schema.String,
  last_name: Schema.String,
  class: Schema.String,
  spec: Schema.String,
  role: Schema.String,
  rank: Schema.String.check(Schema.isMinLength(1)),
  founding: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  duties: Schema.optional(Schema.Array(Schema.String)),
  talents: Schema.optional(Schema.Array(Schema.Struct({
    spec: Schema.NullOr(Schema.String),
    points: Schema.Array(nonNegativeInt),
    active: Schema.Boolean,
  }))),
});

const publicCrewSchema = Schema.Struct({
  slug: crewSlugSchema,
  name: Schema.String,
  seats: Schema.Array(Schema.Struct({ role: roleSchema, raid_seats: nonNegativeInt, filled: nonNegativeInt, open_raid_seats: nonNegativeInt })),
});

export const publicRosterSchema = Schema.Struct({
  characters: Schema.Array(publicRosterCharacterSchema),
  crews: Schema.optional(Schema.Array(publicCrewSchema)),
  classes_by_role: Schema.optional(Schema.Struct({ tank: Schema.Array(classSlugSchema), healer: Schema.Array(classSlugSchema), melee: Schema.Array(classSlugSchema), ranged: Schema.Array(classSlugSchema) })),
  preferred_by_role: Schema.optional(Schema.Struct({ tank: Schema.optional(Schema.String), healer: Schema.optional(Schema.String), melee: Schema.optional(Schema.String), ranged: Schema.optional(Schema.String) })),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});

export type PublicRoster = typeof publicRosterSchema.Type;

export type PublicCrew = typeof publicCrewSchema.Type;
