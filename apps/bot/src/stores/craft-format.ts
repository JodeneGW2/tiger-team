import { strictFields } from "@tiger/core/schema";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { fnv1a32, foldName, sequenceSchema, unixSchema, type AddonJson } from "./addon-wire.ts";
import { PRIMARY_PROFESSIONS, SECONDARY_PROFESSIONS } from "./profession-policy.ts";

export const professions = [...PRIMARY_PROFESSIONS, ...SECONDARY_PROFESSIONS];

export const craftProfessionCodes = professions.map(({ code }) => code);

const professionAliases = [
  ["alchemy", 171, "Alchimie", "Alquimia", "Алхимия", "연금술", "炼金术", "鍊金術"],
  ["blacksmithing", 164, "Schmiedekunst", "Forge", "Herrería", "Ferraria", "Кузнечное дело", "대장기술", "锻造", "鍛造"],
  ["enchanting", 333, "Verzauberkunst", "Enchantement", "Encantamiento", "Encantamento", "Наложение чар", "마법부여", "附魔"],
  ["engineering", 202, "Ingenieurskunst", "Ingénierie", "Ingeniería", "Engenharia", "Инженерное дело", "기계공학", "工程学", "工程學"],
  ["herbalism", 182, "Kräuterkunde", "Herboristerie", "Herboristería", "Herborismo", "Травничество", "약초채집", "草药学", "草藥學"],
  ["leatherworking", 165, "Lederverarbeitung", "Travail du cuir", "Peletería", "Couraria", "Кожевничество", "가죽세공", "制皮", "製皮"],
  ["mining", 186, "Smelting", "Bergbau", "Verhüttung", "Minage", "Fonte", "Minería", "Mineração", "Горное дело", "채광", "采矿", "採礦"],
  ["skinning", 393, "Kürschnerei", "Dépeçage", "Desuello", "Esfolamento", "Снятие шкур", "무두질", "剥皮", "剝皮"],
  ["tailoring", 197, "Schneiderei", "Couture", "Sastrería", "Alfaiataria", "Портняжное дело", "재봉술", "裁缝", "裁縫"],
  ["cooking", 185, "Kochkunst", "Cuisine", "Cocina", "Culinária", "Кулинария", "요리", "烹饪", "烹飪"],
  ["first_aid", 129, "Erste Hilfe", "Secourisme", "Primeros auxilios", "Primeiros Socorros", "Первая помощь", "응급치료", "急救"],
  ["fishing", 356, "Angeln", "Pêche", "Pesca", "Рыбная ловля", "낚시", "钓鱼", "釣魚"],
] satisfies readonly (readonly [string, number, ...string[]])[];

const codeByName: ReadonlyMap<string, string> = new Map([
  ...professions.flatMap(({ code, label }): readonly (readonly [string, string])[] => [[code, code], [foldName(label), code]]),
  ...professionAliases.flatMap(([code, skillLine, ...names]): readonly (readonly [string, string])[] => [
    [String(skillLine), code],
    ...names.map((name): readonly [string, string] => [foldName(name), code]),
  ]),
]);

export function craftProfessionCode(name: string | number): string | null {
  return codeByName.get(foldName(String(name))) ?? null;
}

const encoder = new TextEncoder();

const DAY = 86_400;

export const CRAFT_SCAN_LIFETIME_SECONDS = 30 * DAY;

export const CRAFT_REMOVAL_LIFETIME_SECONDS = 31 * DAY;

export const MAX_CRAFT_EVENT_BYTES = 96 * 1024;

export const MAX_CRAFT_JSON_BYTES = 256 * 1024;

export const MAX_CRAFT_LUA_BYTES = 512 * 1024;

export const MAX_ADDON_REPLY_BYTES = 6 * 1024 * 1024;

export function utf8Size(text: string): number {
  return encoder.encode(text).length;
}

const craftProfessionSet: ReadonlySet<string> = new Set(craftProfessionCodes);

export const craftProfessionSchema = Schema.String.check(Schema.makeFilter((code: string) => craftProfessionSet.has(code)));

export function craftText(max: number, min = 0) {
  return Schema.String.check(Schema.makeFilter((text: string) => !/[\p{Cc}\p{Cs}]|\|[acdhknrst|]/iu.test(text))).pipe(
    Schema.decodeTo(
      Schema.String.check(Schema.isMinLength(min), Schema.makeFilter((text: string) => utf8Size(text) <= max)),
      SchemaTransformation.trim(),
    ),
  );
}

const optionalCraftText = (max: number) => Schema.optional(craftText(max).pipe(
  Schema.decodeTo(
    Schema.UndefinedOr(Schema.String),
    SchemaTransformation.transform({ decode: text => text || undefined, encode: text => text ?? "" }),
  ),
));

export const itemIdSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }));

const reagentSchema = Schema.Struct({
  item_id: Schema.optional(itemIdSchema),
  name: craftText(120, 1),
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
});

const reagentsSchema = Schema.Array(reagentSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12));

const recipeSchema = Schema.Struct({
  recipe_name: craftText(120, 1),
  item_name: optionalCraftText(120),
  item_id: Schema.optional(itemIdSchema),
  recipe_id: Schema.optional(itemIdSchema),
  category: optionalCraftText(64),
  reagents: Schema.optional(reagentsSchema),
});

export const craftSkillSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2000 }));

const craftFields = {
  character: craftText(48, 1),
  profession: craftText(32).pipe(Schema.decodeTo(craftProfessionSchema)),
  scanned_at: unixSchema,
  hash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/u)),
};

const rankFields = { ...craftFields, op: Schema.Literal("rank"), skill: craftSkillSchema, max_skill: craftSkillSchema };

const rankCheck = Schema.makeFilter((event: { readonly skill: number; readonly max_skill: number }) => event.skill <= event.max_skill);

const bookFields = { ...craftFields, op: Schema.Literal("book"), recipes: Schema.Array(recipeSchema).check(Schema.isMaxLength(1024)) };

const removalFields = { ...craftFields, op: Schema.Literal("remove") };

const craftOperationSchema = Schema.Union([
  Schema.Struct(rankFields).check(rankCheck),
  Schema.Struct(bookFields),
  Schema.Struct(removalFields),
]);

const officerFields = { seq: sequenceSchema, kind: Schema.Literal("crafts"), at: unixSchema };

const craftEventSchema = Schema.Union([
  Schema.Struct({ ...rankFields, ...officerFields }).check(rankCheck),
  Schema.Struct({ ...bookFields, ...officerFields }),
  Schema.Struct({ ...removalFields, ...officerFields }),
]);

const decodeCraftEvent = Schema.decodeUnknownOption(craftEventSchema, strictFields);

const decodeCraftOperation = Schema.decodeUnknownOption(craftOperationSchema, strictFields);

export const decodeReagents = Schema.decodeUnknownOption(reagentsSchema, strictFields);

export type CraftEvent = typeof craftEventSchema.Type;

export type CraftOperation = typeof craftOperationSchema.Type;

export type CraftRecipe = typeof recipeSchema.Type;

export type CraftContent = { readonly profession: string } & (
  | { readonly op: "rank"; readonly skill: number; readonly max_skill: number }
  | { readonly op: "book"; readonly recipes: readonly CraftRecipe[] }
  | { readonly op: "remove" }
);

export type RecipeTuple = [recipeName: string, itemName: string, itemId: number, recipeId: number, category: string];

function recipeTuple(recipe: CraftRecipe): RecipeTuple {
  return [recipe.recipe_name, recipe.item_name ?? "", recipe.item_id ?? 0, recipe.recipe_id ?? 0, recipe.category ?? ""];
}

function fields(values: readonly (string | number)[]): string {
  return values.map(value => {
    const text = String(value);

    return utf8Size(text) + ":" + text;
  }).join("");
}

export function craftRecipeKey(recipe: CraftRecipe): string {
  return recipe.recipe_id === undefined ? fields([recipe.recipe_name, recipe.item_id ?? 0, recipe.category ?? ""]) : String(recipe.recipe_id);
}

export function compareBytes(left: Uint8Array, right: Uint8Array): number {
  for (const [index, byte] of left.entries()) {
    const other = right[index];

    if (other === undefined) return 1;

    if (byte !== other) return byte - other;
  }

  return left.length - right.length;
}

export function canonicalCraftContent(content: CraftContent): string {
  const prefix = fields([content.op, content.profession]);

  return Match.value(content).pipe(
    Match.discriminatorsExhaustive("op")({
      remove: () => prefix,
      rank: current => prefix + fields([current.skill, current.max_skill]),
      book: current => {
        const sorted = current.recipes.map(recipe => ({ recipe, key: encoder.encode(craftRecipeKey(recipe)) }))
          .sort((left, right) => compareBytes(left.key, right.key));

        return prefix + sorted.map(({ recipe }) => fields(recipeTuple(recipe))).join("");
      },
    }),
  );
}

export function craftHash(content: CraftContent): string {
  return fnv1a32(canonicalCraftContent(content)).toString(16).padStart(8, "0");
}

export type CraftValidationReason = "too_large" | "invalid_content" | "future_scan" | "expired_scan" | "duplicate_recipe" | "hash_mismatch";

export type CraftValidation<Operation> =
  | { readonly ok: true; readonly event: Operation }
  | { readonly ok: false; readonly reason: CraftValidationReason };

function parseCraft<Operation extends CraftOperation>(decode: (raw: AddonJson) => Option.Option<Operation>, raw: AddonJson, now: number): CraftValidation<Operation> {
  const json = JSON.stringify(raw).replaceAll(/[<>&\u2028\u2029]/gu, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));

  if (utf8Size(json) > MAX_CRAFT_EVENT_BYTES) return { ok: false, reason: "too_large" };
  const parsed = decode(raw);

  if (Option.isNone(parsed)) return { ok: false, reason: "invalid_content" };
  const event = parsed.value;

  if (event.scanned_at > now + 300) return { ok: false, reason: "future_scan" };

  if (event.scanned_at < now - CRAFT_SCAN_LIFETIME_SECONDS) return { ok: false, reason: "expired_scan" };

  if (event.op === "book" && new Set(event.recipes.map(craftRecipeKey)).size !== event.recipes.length) return { ok: false, reason: "duplicate_recipe" };

  if (craftHash(event) !== event.hash) return { ok: false, reason: "hash_mismatch" };

  return { ok: true, event };
}

export function parseCraftEvent(raw: AddonJson, now: number): CraftValidation<CraftEvent> {
  return parseCraft(decodeCraftEvent, raw, now);
}

export function parseCraftOperation(raw: AddonJson, now: number): CraftValidation<CraftOperation> {
  return parseCraft(decodeCraftOperation, raw, now);
}
