import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  DEFAULT_GUILD_CRAFT_LIMIT,
  MAX_GUILD_CRAFT_CHARACTER_LENGTH,
  MAX_GUILD_CRAFT_LIMIT,
  MAX_GUILD_CRAFT_QUERY_LENGTH,
  type GuildCraftMatch,
  type GuildCraftSearchResult,
} from "../stores/craft-store.ts";
import { craftProfessionCodes } from "../stores/craft-format.ts";
import type { ToolAccess } from "../agent-tool-registry.ts";
import { wireTool } from "./projection.ts";
import { Refusal, defineContract, implement, lazyValue, strictFields } from "./contract.ts";
import { PlainJsonInput, effectParameters, orderParameters, trimmedCodePoints } from "./effect-parameters.ts";
import { parseArguments } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

export const GUILD_CRAFTS_ACCESS = { access: "read", who: "member", where: "anywhere", private: true } as const satisfies ToolAccess;

const GUILD_CRAFTS_DESCRIPTION = "Find guild crafters and profession ranks in shared in-game scans. Search by recipe, output item, profession, character, item:<id>, or recipe:<id>.";

export const GUILD_CRAFTS_BASIS = "in_game_scan";

export const GUILD_CRAFTS_EMPTY_NOTE = "No matching shared scan";

export const GUILD_CRAFTS_NOT_MEMBER_MESSAGE = "This search is for active guild members.";

export const GUILD_CRAFTS_INVALID_MESSAGE = "Enter a search query and valid filters.";

export const GUILD_CRAFTS_ACCESS_UNAVAILABLE_MESSAGE = "Craft search access could not be checked. Try again.";

export const GUILD_CRAFTS_UNAVAILABLE_MESSAGE = "Shared craft scans are unavailable. Try again.";

const CraftSearchInput = Schema.Struct({
  query: trimmedCodePoints(1, MAX_GUILD_CRAFT_QUERY_LENGTH),
  profession: Schema.optionalKey(Schema.Literals(craftProfessionCodes)),
  character: Schema.optionalKey(trimmedCodePoints(1, MAX_GUILD_CRAFT_CHARACTER_LENGTH)),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_GUILD_CRAFT_LIMIT }))
    .annotate({ default: DEFAULT_GUILD_CRAFT_LIMIT })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_GUILD_CRAFT_LIMIT))),
});

export type GuildCraftSearchInput = typeof CraftSearchInput.Type;

export const CraftMatch = Schema.Struct({
  character: Schema.String,
  main: Schema.NullOr(Schema.String),
  profession: Schema.String,
  skill: Schema.NullOr(Schema.Finite),
  max_skill: Schema.NullOr(Schema.Finite),
  recipe_name: Schema.NullOr(Schema.String),
  item_name: Schema.NullOr(Schema.String),
  item_id: Schema.NullOr(Schema.Finite),
  recipe_id: Schema.NullOr(Schema.Finite),
  category: Schema.NullOr(Schema.String),
  scanned_at: Schema.Finite,
  stale: Schema.Boolean,
});

export const GuildCraftsWireOutput = Schema.Struct({
  basis: Schema.Literal(GUILD_CRAFTS_BASIS),
  matches: Schema.Array(CraftMatch),
  hasMore: Schema.Boolean,
  note: Schema.optionalKey(Schema.Literal(GUILD_CRAFTS_EMPTY_NOTE)),
});

const decodeCraftSearch = lazyValue(() => Schema.decodeUnknownOption(CraftSearchInput, strictFields));

export const GuildCraftsInput = PlainJsonInput.pipe(
  Schema.decodeTo(
    Schema.toType(Schema.NullOr(CraftSearchInput)),
    SchemaTransformation.transform<GuildCraftSearchInput | null, Schema.Json>({
      decode: value => Option.getOrNull(decodeCraftSearch()(value)),
      encode: value => value,
    }),
  ),
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);

const LoadedGuildCrafts = Schema.Struct({
  outcome: Schema.Literal("loaded"),
  basis: Schema.Literal(GUILD_CRAFTS_BASIS),
  matches: Schema.Array(CraftMatch).check(Schema.isMinLength(1)),
  hasMore: Schema.Boolean,
});

const EmptyGuildCrafts = Schema.Struct({
  outcome: Schema.Literal("empty"),
  basis: Schema.Literal(GUILD_CRAFTS_BASIS),
  matches: Schema.Tuple([]),
  hasMore: Schema.Literal(false),
  note: Schema.Literal(GUILD_CRAFTS_EMPTY_NOTE),
});

export const GuildCraftsOutput = Schema.Union([LoadedGuildCrafts, EmptyGuildCrafts]);

export type GuildCraftsOutput = typeof GuildCraftsOutput.Type;

export const GuildCraftsUnavailableReason = Schema.Literals(["access", "read"]);

export type GuildCraftsUnavailableReason = typeof GuildCraftsUnavailableReason.Type;

export const RefusedGuildCrafts = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    reason: Schema.Literal("not_member"),
    status: Schema.Literal(403),
    message: Schema.Literal(GUILD_CRAFTS_NOT_MEMBER_MESSAGE),
  }),
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    reason: Schema.Literal("invalid_input"),
    status: Schema.Literal(400),
    message: Schema.Literal(GUILD_CRAFTS_INVALID_MESSAGE),
  }),
]);

export const UnavailableEvidenceGuildCrafts = Schema.Struct({
  outcome: Schema.Literal("unavailable_evidence"),
  reason: GuildCraftsUnavailableReason,
  message: Schema.String,
});

export const GuildCraftsFailure = Schema.Union([RefusedGuildCrafts, UnavailableEvidenceGuildCrafts]);

export type GuildCraftsFailure = typeof GuildCraftsFailure.Type;

export class GuildCraftsEvidenceUnavailable extends Schema.TaggedError<GuildCraftsEvidenceUnavailable>()("GuildCraftsEvidenceUnavailable", {
  reason: GuildCraftsUnavailableReason,
  message: Schema.String,
}) {}

export class GuildCraftsReadError extends Error {
  readonly reason: GuildCraftsUnavailableReason;

  constructor(reason: GuildCraftsUnavailableReason, options?: ErrorOptions) {
    super(reason === "access" ? GUILD_CRAFTS_ACCESS_UNAVAILABLE_MESSAGE : GUILD_CRAFTS_UNAVAILABLE_MESSAGE, options);
    this.name = "GuildCraftsReadError";
    this.reason = reason;
  }
}

export interface GuildCraftsRuntime {
  readonly checkAccess: () => Effect.Effect<boolean, GuildCraftsEvidenceUnavailable>;
  readonly search: (
    input: GuildCraftSearchInput,
  ) => Effect.Effect<GuildCraftSearchResult, GuildCraftsEvidenceUnavailable>;
}

export class GuildCraftsStore extends Context.Service<GuildCraftsStore, GuildCraftsRuntime>()("tiger/capabilities/GuildCraftsStore") {}

export type GuildCraftsReply =
  | { readonly basis: typeof GUILD_CRAFTS_BASIS; readonly matches: readonly GuildCraftMatch[]; readonly hasMore: boolean }
  | { readonly basis: typeof GUILD_CRAFTS_BASIS; readonly matches: readonly []; readonly hasMore: false; readonly note: typeof GUILD_CRAFTS_EMPTY_NOTE };

export type GuildCraftsWireReply = GuildCraftsReply | { readonly error: string };

const guildCraftsParameters = lazyValue((): JsonSchema.JsonSchema => orderParameters(effectParameters(CraftSearchInput, strictFields)));

export const guildCraftsContract = defineContract({
  name: "guild_crafts",
  description: GUILD_CRAFTS_DESCRIPTION,
  access: GUILD_CRAFTS_ACCESS,
  get parameters(): JsonSchema.JsonSchema {
    return guildCraftsParameters();
  },
  input: GuildCraftsInput,
  decodeOptions: strictFields,
  output: GuildCraftsOutput,
  failure: GuildCraftsFailure,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

const NOT_MEMBER_REFUSAL: GuildCraftsFailure = {
  outcome: "refused", reason: "not_member", status: 403, message: GUILD_CRAFTS_NOT_MEMBER_MESSAGE,
};

const INVALID_INPUT_REFUSAL: GuildCraftsFailure = {
  outcome: "refused", reason: "invalid_input", status: 400, message: GUILD_CRAFTS_INVALID_MESSAGE,
};

function failUnavailable({ reason, message }: { readonly reason: GuildCraftsUnavailableReason; readonly message: string }) {
  return Effect.fail<GuildCraftsFailure>({ outcome: "unavailable_evidence", reason, message });
}

export const guildCraftsAction = implement(guildCraftsContract, input => Effect.gen(function*() {
  const runtime = yield* GuildCraftsStore;

  if (input === null) {
    const active = yield* runtime.checkAccess().pipe(
      Effect.catchTag("GuildCraftsEvidenceUnavailable", failUnavailable),
    );

    return yield* Effect.fail(active ? INVALID_INPUT_REFUSAL : NOT_MEMBER_REFUSAL);
  }

  const page = yield* runtime.search(input).pipe(
    Effect.catchTag("GuildCraftsEvidenceUnavailable", failUnavailable),
  );

  if (page.status === "denied") {
    return yield* Effect.fail(NOT_MEMBER_REFUSAL);
  }

  if (page.matches.length === 0) {
    if (page.hasMore) {
      return yield* failUnavailable({ reason: "read", message: GUILD_CRAFTS_UNAVAILABLE_MESSAGE });
    }

    return {
      outcome: "empty",
      basis: GUILD_CRAFTS_BASIS,
      matches: [],
      hasMore: false,
      note: GUILD_CRAFTS_EMPTY_NOTE,
    };
  }

  const matches = page.matches.slice(0, input.limit);
  const hasMore = page.hasMore || page.matches.length > input.limit;

  return {
    outcome: "loaded",
    basis: GUILD_CRAFTS_BASIS,
    matches,
    hasMore,
  };
}));

export function projectGuildCraftsOutput(output: GuildCraftsOutput): GuildCraftsReply {
  if (output.outcome === "empty") {
    return { basis: output.basis, matches: [], hasMore: false, note: output.note };
  }

  return { basis: output.basis, matches: output.matches, hasMore: output.hasMore };
}

export function projectGuildCraftsTool<R>(
  read: (raw: Schema.Json) => Effect.Effect<GuildCraftsWireReply, Error, R>,
): ReadOnlyTextTool<Error, R> {
  return wireTool(guildCraftsContract, { output: GuildCraftsWireOutput, failure: Refusal }, raw => read(parseArguments(raw)));
}
