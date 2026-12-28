import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import {
  CraftStore,
  CraftStoreError,
  validateGuildCraftSearch,
  type CraftHeaders,
  type GuildCraftSearch,
  type GuildCraftSearchResult,
  type MemberCraftResult,
  type ScannedRecipeReagents,
} from "../stores/craft-store.ts";
import { parseCraftOperation } from "../stores/craft-format.ts";
import { D1Failed } from "../stores/d1.ts";
import { MemberKeyStoreError, type MemberUpdateKey } from "../stores/member-key-store.ts";
import { RosterNameStoreError } from "../stores/roster-name-store.ts";

const mapCraftError = (error: D1Failed): D1Failed =>
  error.cause instanceof CraftStoreError || error.cause instanceof MemberKeyStoreError || error.cause instanceof RosterNameStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

export const readRecipeReagents = (
  name: string,
): Effect.Effect<ScannedRecipeReagents | null, D1Failed, CraftStore> =>
  Effect.flatMap(CraftStore, store => store.readRecipeReagents(name)).pipe(Effect.mapError(mapCraftError));

export const listRecipeReagents = (profession: string | null) =>
  Effect.flatMap(CraftStore, store => store.listRecipeReagents(profession)).pipe(Effect.mapError(mapCraftError));

export const craftCharacters = () =>
  Effect.flatMap(CraftStore, store => store.characters()).pipe(Effect.mapError(mapCraftError));

export const craftState = (now: number, replyRoom: number) =>
  Effect.flatMap(CraftStore, store => store.state(now, replyRoom)).pipe(Effect.mapError(mapCraftError));

export const readCraftHeaders = (now: number) =>
  Effect.flatMap(CraftStore, store => store.readHeaders(now)).pipe(Effect.mapError(mapCraftError));

export const assembleCraftState = (headers: CraftHeaders) =>
  Effect.flatMap(CraftStore, store => store.assembleState(headers)).pipe(Effect.mapError(mapCraftError));

export const applyMemberCrafts = (
  key: MemberUpdateKey,
  operations: readonly Schema.Json[],
  now: string,
  nowSeconds: number,
): Effect.Effect<readonly MemberCraftResult[] | null, D1Failed, CraftStore> => {
  const rejected: MemberCraftResult[] = [];
  let hasValid = false;

  for (const [index, raw] of operations.entries()) {
    const parsed = parseCraftOperation(raw, nowSeconds);

    if (parsed.ok) {
      hasValid = true;
      break;
    }

    rejected.push({ index, status: "rejected", reason: parsed.reason });
  }

  if (!hasValid) return Effect.succeed<readonly MemberCraftResult[] | null>(rejected);

  return Effect.flatMap(CraftStore, store => store.applyMemberCrafts(key, operations, now, nowSeconds)).pipe(Effect.mapError(mapCraftError));
};

export const searchGuildCrafts = (
  search: GuildCraftSearch,
): Effect.Effect<GuildCraftSearchResult, D1Failed, CraftStore> => {
  const invalid = validateGuildCraftSearch(search);

  if (invalid !== null) {
    return Effect.fail(new D1Failed({ operation: "addon-crafts.searchGuildCrafts", cause: new Error(invalid) }));
  }

  return Effect.flatMap(CraftStore, store => store.searchGuildCrafts(search)).pipe(Effect.mapError(mapCraftError));
};
