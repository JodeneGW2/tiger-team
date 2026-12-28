import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import type { Chat } from "./chat-tool.ts";
import { RequestTime, defineContract, implement, strictFields, type Operation } from "./contract.ts";
import { strictParameters, trimmedResult } from "./effect-parameters.ts";

const DESCRIPTION = "Read guild records. Use roster for active raiders by main character, role and Discord alias. Start with topic alone and follow nextOffset until null. Use raids for past and upcoming raids, bosses, kills and pulls. Use members for roster and rank counts, joins, departures, trials and how many members each crew has (Onyx or Amber). Officers also get application and open trial review counts. With a name or character in query, members returns only matches, including crew and addon specs compared with /me. Loot uses the /me spec.";

export const GUILD_FACTS_INVALID_MESSAGE = "Give a topic from roster, raids or members. For one player use members with query. For roster start with topic alone. The optional limit is 1 to 40. Pass nextOffset as offset until null.";

const NOT_MEMBER_MESSAGE = "Guild facts are for members of the guild.";

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

const GENERAL_TOPICS = ["raids", "members"] as const;

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }));

const Days = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }));

const Query = Schema.String.pipe(Schema.decodeTo(
  Schema.String.check(trimmedResult, Schema.isMaxCodePoints(120)),
  SchemaTransformation.trim(),
));

const TopicArguments = Schema.Struct({
  topic: Schema.Literals(GENERAL_TOPICS),
  query: Schema.optionalKey(Query),
  days: Schema.optionalKey(Days),
  limit: Limit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(15))),
});

const RosterArguments = Schema.Struct({
  topic: Schema.Literal("roster"),
  offset: Offset.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  limit: Limit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(40))),
});

export const GuildFactsInput = Schema.Union([TopicArguments, RosterArguments]);

export type GuildFactsInput = typeof GuildFactsInput.Type;

const TopicParameters = Schema.Struct({
  topic: Schema.Literals(["roster", ...GENERAL_TOPICS]),
  offset: Schema.optionalKey(Offset),
  query: Schema.optionalKey(Schema.String),
  days: Schema.optionalKey(Days),
  limit: Schema.optionalKey(Limit),
});

export type Arguments = typeof TopicArguments.Type;

export type RosterInput = typeof RosterArguments.Type;

const maybeText = Schema.NullOr(Schema.String);

const alias = Schema.optional(Schema.String);

const Roster = Schema.Struct({
  members: Schema.Array(Schema.Struct({ name: Schema.String, character: maybeText, discord: alias, mention: Schema.String, role: maybeText })),
  nextOffset: Schema.NullOr(Schema.Int),
});

const Raid = Schema.Struct({
  id: Schema.Int, title: Schema.String, instance: Schema.String, starts_at: Schema.String, status: Schema.String, signed_in: Schema.Int,
});

const Boss = Schema.Struct({ raid: Schema.Int, boss: Schema.String, status: Schema.String, pulls: Schema.Int, killed_at: maybeText });

const Raids = Schema.Struct({
  totals: Schema.Struct({
    raidsHeld: Schema.Int, raidsUpcoming: Schema.Int, raidsCancelled: Schema.Int,
    firstRaid: maybeText, latestRaid: maybeText,
  }),
  note: Schema.optional(Schema.String), attendedNames: Schema.optional(Schema.String),
  upcoming: Schema.Array(Raid), past: Schema.Array(Schema.Struct({ ...Raid.fields, attended: Schema.NullOr(Schema.Int) })), bosses: Schema.Array(Boss),
});

const AddonSpec = Schema.Struct({
  character: Schema.String, addonSpecs: Schema.String, activeSpec: maybeText,
  meSpec: Schema.String, differsFromMe: Schema.Boolean, classDiffers: Schema.Boolean,
});

const identity = { id: Schema.String, name: Schema.String, rank: Schema.String, crew: maybeText };

const linked = { character: maybeText, discord: alias };

const Matches = Schema.Struct({
  matches: Schema.Array(Schema.Struct({
    ...identity, duties: Schema.String, joined_at: Schema.String, ...linked, raiding: Schema.Boolean,
    characters: maybeText, mention: Schema.String, addonSpecs: Schema.optional(Schema.Array(AddonSpec)),
  })),
});

const Summary = Schema.Struct({
  activeRaidRosterCount: Schema.Int,
  activeRaidRosterRoleCounts: Schema.Struct({ tank: Schema.Int, healer: Schema.Int, melee: Schema.Int, ranged: Schema.Int, unrecorded: Schema.Int }),
  rankCounts: Schema.Array(Schema.Struct({ rank: Schema.String, members: Schema.Int })),
  note: Schema.String,
  crewCounts: Schema.Array(Schema.Struct({ crew: Schema.String, members: Schema.Int })),
  joinedInWindow: Schema.Array(Schema.Struct({
    ...identity, joined_at: Schema.String, main: maybeText, ...linked, raiding: Schema.Boolean, mention: Schema.String,
  })),
  leftInWindow: Schema.Int,
  trials: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, joined_at: Schema.String, ...linked, mention: Schema.String })),
  officerCounts: Schema.optional(Schema.Struct({
    applicationsByStatus: Schema.Array(Schema.Struct({ status: Schema.String, applications: Schema.Int })),
    openTrialReviews: Schema.Int, note: Schema.String,
  })),
});

export const GuildFactsOutput = Schema.Union([
  Schema.Struct({ topic: Schema.Literal("roster"), asOf: Schema.String, ...Roster.fields }),
  Schema.Struct({ topic: Schema.Literal("raids"), asOf: Schema.String, ...Raids.fields }),
  Schema.Struct({ topic: Schema.Literal("members"), asOf: Schema.String, ...Matches.fields }),
  Schema.Struct({ topic: Schema.Literal("members"), asOf: Schema.String, ...Summary.fields }),
]);

export type GuildFactsOutput = typeof GuildFactsOutput.Type;

export const GuildFactsRefusal = Schema.Struct({ error: Schema.String });

export type GuildFactsRefusal = typeof GuildFactsRefusal.Type;

export interface GuildFactsCaller {
  readonly rank: string;
  readonly lead: number;
}

export class GuildFactsRecords extends Context.Service<GuildFactsRecords, {
  readonly caller: () => Operation<GuildFactsCaller | null>;
  readonly roster: (input: RosterInput) => Operation<typeof Roster.Type>;
  readonly raids: (input: Arguments, lead: boolean) => Operation<typeof Raids.Type>;
  readonly members: (input: Arguments, officer: boolean) => Operation<typeof Summary.Type | typeof Matches.Type>;
}>()("tiger/capabilities/GuildFactsRecords") {}

const GUILD_FACTS_PARAMETERS = strictParameters(TopicParameters);

export const guildFactsContract = defineContract({
  name: "guild_facts" satisfies AgentToolName,
  description: DESCRIPTION,
  access: AGENT_TOOLS.guild_facts,
  parameters: GUILD_FACTS_PARAMETERS,
  chat: { arguments: "required", json: "plain", invalid: GUILD_FACTS_INVALID_MESSAGE } as const satisfies Chat,
  decodeOptions: strictFields,
  input: GuildFactsInput,
  output: GuildFactsOutput,
  failure: GuildFactsRefusal,
  annotations: READ,
});

export const guildFacts = implement(guildFactsContract, input => Effect.gen(function*() {
  const records = yield* GuildFactsRecords;
  const { now: asOf } = yield* RequestTime;
  const caller = yield* records.caller();

  if (caller === null) return yield* Effect.fail({ error: NOT_MEMBER_MESSAGE });

  return yield* Match.value(input).pipe(
    Match.when({ topic: "roster" }, current => records.roster(current).pipe(Effect.map(data => ({ topic: current.topic, asOf, ...data }) as const))),
    Match.when({ topic: "raids" }, current => records.raids(current, caller.lead === 1).pipe(Effect.map(data => ({ topic: current.topic, asOf, ...data }) as const))),
    Match.when({ topic: "members" }, current => records.members(current, caller.rank === "gm" || caller.rank === "officer").pipe(Effect.map(data => ({ topic: current.topic, asOf, ...data }) as const))),
    Match.exhaustive,
  );
}));
