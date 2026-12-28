import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { toError } from "@tiger/core/error";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { decodeHTML } from "entities";
import { readRecipeReagents } from "./domain/addon-crafts.ts";
import { CraftStore } from "./stores/craft-store.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { D1Failed } from "./stores/d1.ts";
import { GAME_ID_MAX } from "@tiger/core/boss-strategy";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { findLeaseLost } from "./capabilities/lease.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { GameLookup, RecipeLookup, gameLookup, recipeMaterials, type GameLookupKind, type LookupResult } from "./capabilities/game-lookup.ts";
import type { ResolvedRecipe } from "./capabilities/auction.ts";
import { gameName, RECIPE_PREFIX } from "./capabilities/game-lookup-names.ts";

type Kind = Exclude<GameLookupKind, "any">;

const NAMES: ReadonlyMap<number, Kind> = new Map([[1, "npc"], [3, "item"], [5, "quest"], [6, "spell"]]);

const suggestionItem = looseStruct({
  type: Schema.Finite,
  id: Schema.Finite,
  name: Schema.String,
  rank: Schema.optional(Schema.NullOr(Schema.String)),
  pinDescription: Schema.optional(Schema.NullOr(Schema.String)),
  pinBreadcrumb: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

const decodeSuggestions = Schema.decodeUnknownSync(Schema.Struct({
  results: Schema.Array(suggestionItem),
}));

const decodeTooltip = Schema.decodeUnknownSync(looseStruct({ tooltip: Schema.optional(Schema.NullOr(Schema.String)) }));

type LookupAnswer =
  | ReturnType<typeof decodeSuggestions>
  | ReturnType<typeof decodeTooltip>;

type PendingLookup = Map<string, Promise<LookupAnswer>>;

function tooltipText(html: string): string {
  const lines = html.replace(/<!--.*?-->/gsu, "").replace(/<br\s*\/?>|<\/?(?:tr|table|div|p)\b[^>]*>/giu, "\n").replace(/<\/t[dh]>/giu, " ").replace(/<[^>]*>/gu, "");

  return decodeHTML(lines).split("\n").map(line => line.replace(/\s+/gu, " ").trim()).filter(Boolean).join("\n");
}

export interface Reagent {
  readonly item: string;
  readonly itemId: number;
  readonly count: number;
}

const REAGENT_BLOCK = /Reagents:(?:\s|<br\s*\/?>)*<div[^>]*>([\s\S]*?)<\/div>|<div[^>]*whtt-reagents[^>]*>([\s\S]*?)<\/div>/iu;

const REAGENT_LINK = /<a href="\/forever\/item=(\d+)[^"]*"[^>]*>([^<]+)<\/a>((?:\s|&nbsp;|&#160;|\u00a0)*\((\d+)\))?/giu;

export function parseReagents(html: string): Reagent[] | null {
  const block = REAGENT_BLOCK.exec(html.replace(/<!--.*?-->/gsu, ""));
  const list = block?.[1] ?? block?.[2];

  if (list === undefined) return null;
  const reagents = [...list.matchAll(REAGENT_LINK)].map(match => ({ item: decodeHTML(match[2] ?? "").trim(), itemId: Number(match[1]), count: match[4] === undefined ? 1 : Number(match[4]) }));

  return reagents.length > 0 ? reagents : null;
}

function requiredSkill(html: string): string | undefined {
  const found = /Requires <a href="\/forever\/skill=\d+[^"]*"[^>]*>([^<]+)<\/a> \((\d+)\)/u.exec(html);

  return found === null ? undefined : `${decodeHTML(found[1] ?? "")} (${found[2]})`;
}

export const REAGENT_NOTE = "Each count is for one craft. Wowhead writes a count only when it is more than 1, so these counts are exact, including the 1s.";

type JsonDecoder<T> = ReturnType<typeof Schema.decodeUnknownSync<Schema.Decoder<T, never>>>;

async function loadJson<T>(transport: typeof fetch, url: string, decode: JsonDecoder<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await transport(url, { headers: { Accept: "application/json", "User-Agent": "TigerTeamBot/1.0 (+https://tigerteam.gg)" }, signal: AbortSignal.timeout(8_000) });

      if (response.ok) return decode(await response.json());

      if (response.status < 500 || attempt > 0) throw new Error(`Wowhead HTTP ${response.status}`);
      await response.body?.cancel();
    } catch (error) {
      const lease = findLeaseLost(error);

      if (lease !== null) throw lease;

      if (attempt > 0 || (error instanceof Error && error.message.startsWith("Wowhead HTTP"))) throw error;
    }

    await new Promise(resolve => setTimeout(resolve, 300));
  }
}

const ANSWER_KEEP_URLS = 600;

export function keepBounded<V>(cache: Map<string, V>, key: string, value: V, limit: number): void {
  cache.delete(key);
  cache.set(key, value);

  if (cache.size > limit) cache.delete(cache.keys().next().value ?? key);
}

export interface GameLookupCacheState {
  readonly answers: Map<string, LookupAnswer>;
  readonly results: Map<string, LookupResult>;
}

export function createGameLookupCache(): GameLookupCacheState {
  return {
    answers: new Map(),
    results: new Map(),
  };
}

export class GameLookupCache extends Context.Service<GameLookupCache, GameLookupCacheState>()(
  "@tiger/bot/GameLookupCache",
) {
  static readonly layer: Layer.Layer<GameLookupCache> = Layer.sync(GameLookupCache, createGameLookupCache);
}

async function readJson<T extends LookupAnswer>(transport: typeof fetch, url: string, decode: JsonDecoder<T>, pending?: PendingLookup, cache?: GameLookupCacheState): Promise<T> {
  const answers = cache?.answers;

  if (answers !== undefined && answers.has(url)) return decode(answers.get(url));
  const active = pending?.get(url);

  if (active !== undefined) return decode(await active);
  const read = loadJson(transport, url, decode);
  pending?.set(url, read);

  try {
    const body = await read;

    if (answers !== undefined) keepBounded(answers, url, body, ANSWER_KEEP_URLS);

    return body;
  } finally {
    pending?.delete(url);
  }
}

export interface ForeverMatch {
  readonly kind: Kind;
  readonly id: number;
  readonly name: string;
  readonly summary: string | undefined;
  readonly category: string | undefined;
  readonly rank: string | undefined;
}

export async function foreverSearch(transport: typeof fetch, name: string, kind: Kind | "any" = "any", cache?: GameLookupCacheState, pending?: PendingLookup): Promise<ForeverMatch[]> {
  const found = (await readJson(transport, `https://www.wowhead.com/forever/search/suggestions-template?q=${encodeURIComponent(gameName(name))}`, decodeSuggestions, pending, cache)).results
    .filter(result => NAMES.has(result.type) && (kind === "any" || NAMES.get(result.type) === kind));

  return found.map(result => ({ kind: NAMES.get(result.type) ?? "spell", id: result.id, name: result.name, summary: result.pinDescription ?? undefined, category: result.pinBreadcrumb?.join(" / "), rank: result.rank ?? undefined }));
}

const USE_SPELL_LINK = /Use:(?:\s|&nbsp;|&#160;|\u00a0)*<a href="\/forever\/spell=(\d{1,10})(?=[/"?#])/giu;

export function parseUseSpell(html: string): number | null {
  const spells = new Set([...html.replace(/<!--.*?-->/gsu, "").matchAll(USE_SPELL_LINK)].map(match => Number(match[1])));

  for (const spell of spells) if (spell < 1 || spell > GAME_ID_MAX) return null;

  const [only] = spells;

  return spells.size === 1 && only !== undefined ? only : null;
}

async function readTooltip(transport: typeof fetch, kind: Kind, id: number, cache?: GameLookupCacheState, pending?: PendingLookup): Promise<string> {
  try {
    return (await readJson(transport, `https://nether.wowhead.com/forever/tooltip/${kind}/${id}`, decodeTooltip, pending, cache)).tooltip ?? "";
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return "";
  }
}

export async function foreverUseSpell(transport: typeof fetch, itemId: number, cache?: GameLookupCacheState): Promise<number | null> {
  return parseUseSpell(await readTooltip(transport, "item", itemId, cache));
}

const RESULT_KEEP_NAMES = 300;

export function gameLookupTool(transport: typeof fetch = fetch, cache: GameLookupCacheState = createGameLookupCache()): ReadOnlyTextTool {
  const pending = new Map<string, Promise<LookupAnswer>>();
  const { results } = cache;

  const services = Context.make(GameLookup, {
    lookup: (name, requested) => Effect.tryPromise({
      try: async (): Promise<LookupResult> => {
        const key = `${requested}:${name.toLowerCase()}`;
        const kept = results.get(key);

        if (kept !== undefined) return kept;

        try {
          const found = await foreverSearch(transport, name, requested, cache, pending);

          const matches = await Promise.all(found.map(async result => {
            const { kind } = result;
            const html = await readTooltip(transport, kind, result.id, cache, pending);
            const details = tooltipText(html);
            const reagents = parseReagents(html) ?? undefined;

            return { kind, id: result.id, name: result.name, url: `https://www.wowhead.com/forever/${kind}=${result.id}`, category: result.category, summary: result.summary, details: details || undefined, reagents, reagentNote: reagents === undefined ? undefined : REAGENT_NOTE };
          }));

          const reply: LookupResult = matches.length > 0 ? { source: "Wowhead Forever database", matches } : { matches: [], error: `Wowhead has no Forever ${requested === "any" ? "spell, item, quest or NPC" : requested} named ${name}.` };

          keepBounded(results, key, reply, RESULT_KEEP_NAMES);

          return reply;
        } catch (error) {
          const lease = findLeaseLost(error);

          if (lease !== null) throw lease;

          return { matches: [], error: "The Wowhead lookup is unavailable. I cannot verify that game data. This says nothing about whether the name exists." };
        }
      },
      catch: toError,
    }).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        return lease !== null
          ? Effect.die(lease)
          : Effect.fail({ matches: [], error: "The Wowhead lookup is unavailable. I cannot verify that game data. This says nothing about whether the name exists." });
      }),
      Effect.flatMap(reply => "error" in reply ? Effect.fail(reply) : Effect.succeed(reply)),
    ),
  });

  return chatTool(gameLookup, services);
}

export type ResolvedRecipeResult = ResolvedRecipe | { readonly error: string; readonly unavailable?: true };

async function resolveRecipeFromWowhead(transport: typeof fetch, wanted: string, cache: GameLookupCacheState): Promise<ResolvedRecipeResult> {
  const same = (name: string) => name.replace(RECIPE_PREFIX, "").toLowerCase() === wanted.toLowerCase();

  try {
    const found = await foreverSearch(transport, wanted, "any", cache);

    const order = [
      ...found.filter(match => match.kind === "spell" && same(match.name)),
      ...found.filter(match => match.kind === "item" && RECIPE_PREFIX.test(match.name) && same(match.name)),
      ...found.filter(match => match.kind === "spell" && !same(match.name)),
    ].slice(0, 4);

    for (const match of order) {
      const html = await readTooltip(transport, match.kind, match.id, cache);
      const reagents = parseReagents(html);

      if (reagents === null) continue;
      const name = match.name.replace(RECIPE_PREFIX, "");

      return {
        basis: "wowhead",
        source: "Wowhead Forever database (no guild scan has this recipe yet)",
        name,
        recipe: { name, url: `https://www.wowhead.com/forever/${match.kind}=${match.id}`, requires: requiredSkill(html) },
        makes: undefined,
        reagents,
        note: `${REAGENT_NOTE} Totals assume one item for each craft.`,
      };
    }

    return { error: `I found no reagent list for ${wanted} in Wowhead's Forever data. Say that you could not confirm the materials; do not guess the counts.` };
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return { error: "The Wowhead lookup is unavailable, so the materials are not confirmed. Say so; do not guess the counts.", unavailable: true };
  }
}

export const resolveRecipe = (
  transport: typeof fetch,
  wanted: string,
): Effect.Effect<ResolvedRecipeResult, never, CraftStore | GameLookupCache> =>
  Effect.gen(function* () {
    const cache = yield* GameLookupCache;

    const scanned = yield* readRecipeReagents(wanted).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        return lease !== null ? Effect.die(lease) : Effect.succeed(null);
      }),
    );

    if (scanned !== null) {
      return {
        basis: "in_game_scan",
        source: "The guild's shared in-game craft scans (the addon read these counts in the game)",
        name: scanned.recipeName,
        recipe: { name: scanned.recipeName, profession: scanned.profession, recipeId: scanned.recipeId, scannedAt: new Date(scanned.observedAt * 1_000).toISOString().slice(0, 10) },
        makes: scanned.itemName ?? undefined,
        reagents: scanned.reagents.map(reagent => ({ item: reagent.name, itemId: reagent.item_id, count: reagent.count })),
        note: "Each count is for one craft, read in the game. Totals assume one item for each craft.",
      };
    }

    return yield* Effect.tryPromise({
      try: () => resolveRecipeFromWowhead(transport, wanted, cache),
      catch: toError,
    }).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        return lease !== null
          ? Effect.die(lease)
          : Effect.succeed<ResolvedRecipeResult>({ error: "The Wowhead lookup is unavailable, so the materials are not confirmed. Say so; do not guess the counts.", unavailable: true });
      }),
    );
  });

export const recipeMaterialsTool = (
  transport: typeof fetch = fetch,
): Effect.Effect<ReadOnlyTextTool<Error | D1Failed, BotOperation>, never, GameLookupCache> =>
  Effect.map(GameLookupCache, cache =>
    chatTool(recipeMaterials, Context.make(RecipeLookup, {
      resolve: wanted => resolveRecipe(transport, wanted).pipe(
        Effect.provideService(GameLookupCache, cache),
        Effect.flatMap(resolved => "error" in resolved ? Effect.fail(resolved) : Effect.succeed(resolved)),
      ),
    })));
