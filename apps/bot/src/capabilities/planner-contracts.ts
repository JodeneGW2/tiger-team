import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import { trimmedResult } from "./effect-parameters.ts";
import { defineContract, strictFields } from "./contract.ts";

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

const Term = Schema.String.pipe(Schema.decodeTo(
  Schema.String.check(trimmedResult, Schema.isMinLength(1), Schema.isMaxLength(200)), SchemaTransformation.trim(),
));

function pageNumber(minimum: number, maximum: number, fallback: number) {
  return Schema.Int.check(Schema.isBetween({ minimum, maximum })).annotate({ default: fallback })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(fallback)));
}

const Limit = pageNumber(1, 20, 10);

const Offset = pageNumber(0, Number.MAX_SAFE_INTEGER, 0);

const RaidId = Schema.Int.check(Schema.isGreaterThan(0));

export interface PersonNames {
  readonly name: string;
  readonly character: string | null;
  readonly discord: string | undefined;
}

const Count = Schema.Finite;

const Role = Schema.String;

const NOT_A_MEMBER = "You cannot use this read tool.";

const NO_ROSTER = "The raid is missing or you cannot read its roster.";

const NotAMember = Schema.Struct({ error: Schema.Literal(NOT_A_MEMBER) });

const NoRoster = Schema.Struct({ error: Schema.Literals([NOT_A_MEMBER, NO_ROSTER]) });

export type NotAMember = typeof NotAMember.Type;

export type NoRoster = typeof NoRoster.Type;

export const notAMember: NotAMember = { error: NOT_A_MEMBER };

export const noRoster: NoRoster = { error: NO_ROSTER };

const FoundMember = Schema.Struct({
  name: Schema.String,
  rank: Schema.String,
  duties: Schema.String,
  character: Schema.NullOr(Schema.String),
  class: Schema.NullOr(Schema.String),
  spec: Schema.NullOr(Schema.String),
  role: Schema.NullOr(Schema.String),
  discord: Schema.optional(Schema.String),
  raiding: Schema.Boolean,
});

export type FoundMember = typeof FoundMember.Type;

export const findMemberContract = defineContract({
  name: "find_member" satisfies AgentToolName,
  description: "Find active members by Discord name or character. Returns public rank, raiding (false for non-raiding social 'member' rank), duties and characters with class, spec and role. Never suggest raiding: false members for raid roles or compositions.",
  access: AGENT_TOOLS.find_member,
  decodeOptions: strictFields,
  input: Schema.Struct({ name: Term }),
  output: Schema.Array(FoundMember),
  failure: Schema.Never,
  annotations: READ,
});

const KnowledgeSection = Schema.Struct({ title: Schema.String, url: Schema.String, text: Schema.String });

export type KnowledgeSection = typeof KnowledgeSection.Type;

export const searchKnowledgeContract = defineContract({
  name: "search_knowledge" satisfies AgentToolName,
  description: "Search public FAQ, loot rules, raid schedule and commands built from the site.",
  access: AGENT_TOOLS.search_knowledge,
  decodeOptions: strictFields,
  input: Schema.Struct({ query: Term }),
  output: Schema.Array(KnowledgeSection),
  failure: Schema.Never,
  annotations: READ,
});

const ScheduledRaid = Schema.Struct({
  id: Count,
  title: Schema.String,
  instance: Schema.String,
  size: Count,
  starts_at: Schema.String,
  ends_at: Schema.String,
  is_optional: Count,
  status: Schema.String,
  kind: Schema.Literals(["optional", "official"]),
  crew: Schema.NullOr(Schema.String),
  roster: Schema.optional(Schema.Struct({ draftExpiresAt: Schema.NullOr(Schema.String), confirmedAt: Schema.NullOr(Schema.String) })),
  discord_start: Schema.String,
  held: Schema.optional(Schema.Literal(true)),
  posts_at: Schema.optional(Schema.String),
});

export type ScheduledRaid = typeof ScheduledRaid.Type;

export const raidScheduleContract = defineContract({
  name: "raid_schedule" satisfies AgentToolName,
  description: "Current and planned raids. Match by date, name, size, kind and crew. Ask which raid if several fit. Officers in private see held raids and roster draft and confirmation times. When the page is full, increase offset by limit for more raids.",
  access: AGENT_TOOLS.raid_schedule,
  decodeOptions: strictFields,
  input: Schema.Struct({ limit: Limit, offset: Offset }),
  output: Schema.Array(ScheduledRaid),
  failure: NotAMember,
  annotations: READ,
});

const RosterNames = { name: Schema.String, character: Schema.NullOr(Schema.String), discord: Schema.optional(Schema.String) };

const RosterMember = Schema.Struct({
  ...RosterNames,
  role: Role,
  state: Schema.String,
  absent: Schema.Boolean,
  level: Schema.optional(Schema.NullOr(Count)),
});

const SignupChange = Schema.Struct({
  ...RosterNames,
  outAt: Schema.String,
  leftGuild: Schema.optional(Schema.Literal(true)),
  source: Schema.String,
  latestSeat: Schema.optional(Schema.Struct({ seat: Schema.Literals(["main", "reserve"]), role: Role, character: Schema.String, confirmedAt: Schema.String })),
});

const PendingSeat = Schema.Struct({
  ...RosterNames,
  memberId: Schema.String,
  characterId: Count,
  seat: Schema.Literals(["main", "reserve"]),
  role: Role,
  group: Schema.NullOr(Count),
  source: Schema.String,
});

const PendingProposal = Schema.Struct({ id: Schema.String, expiresAt: Schema.String, list: Schema.String, seats: Schema.Array(PendingSeat) });

const RosterRead = Schema.Struct({
  members: Schema.Array(RosterMember),
  gaps: Schema.Struct({ tank: Count, healer: Count, melee: Count, ranged: Count }),
  levelsObservedAt: Schema.optional(Schema.NullOr(Schema.String)),
  signupChanges: Schema.optional(Schema.Array(SignupChange)),
  signupChangesTruncated: Schema.optional(Schema.Literal(true)),
  pendingProposal: Schema.optional(PendingProposal),
});

export type RosterRead = typeof RosterRead.Type;

export type RosterMember = typeof RosterMember.Type;

export type SignupChange = typeof SignupChange.Type;

export type PendingProposal = typeof PendingProposal.Type;

export const raidRosterContract = defineContract({
  name: "raid_roster" satisfies AgentToolName,
  description: "Read names, characters, roles, signup states and absence flags for one raid. Use this list to find replacements by role. For signup or thread removals, officers in private can read signupChanges. It gives the last confirmed seat, out time and recorded source. An unknown source or leftGuild flag does not explain why someone went out. Never guess who acted. For officers in private, pendingProposal is the saved roster draft that still waits for Confirm: its id, expiry and every seat with seat, role and ids. It is a draft, not who is seated. Pass its id to draft_raid to change one seat.",
  access: AGENT_TOOLS.raid_roster,
  decodeOptions: strictFields,
  input: Schema.Struct({ raid: RaidId }),
  output: RosterRead,
  failure: NoRoster,
  annotations: READ,
});

const OwnCharacter = Schema.Struct({
  id: Count,
  first_name: Schema.String,
  last_name: Schema.String,
  class: Schema.String,
  spec: Schema.String,
  role: Role,
  is_main: Count,
  level: Schema.NullOr(Count),
  addon_specs: Schema.optional(Schema.String),
  readToken: Schema.optional(Schema.String),
});

export type OwnCharacter = typeof OwnCharacter.Type;

export const myCharactersContract = defineContract({
  name: "my_characters" satisfies AgentToolName,
  description: "Read only the current caller's active characters, with the id and readToken that set_my_character_spec needs. The caller is fixed by the bot.",
  access: AGENT_TOOLS.my_characters,
  decodeOptions: strictFields,
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Array(OwnCharacter),
  failure: NotAMember,
  annotations: READ,
});

const OwnSignup = Schema.Struct({
  raid: Count,
  title: Schema.String,
  instance: Schema.String,
  starts_at: Schema.String,
  status: Schema.String,
  state: Schema.String,
  character: Schema.NullOr(Schema.String),
});

export type OwnSignup = typeof OwnSignup.Type;

export const mySignupsContract = defineContract({
  name: "my_signups" satisfies AgentToolName,
  description: "Read only the current caller's upcoming raid signups. The caller is fixed by the bot.",
  access: AGENT_TOOLS.my_signups,
  decodeOptions: strictFields,
  input: Schema.Struct({ limit: Limit }),
  output: Schema.Array(OwnSignup),
  failure: NotAMember,
  annotations: READ,
});
