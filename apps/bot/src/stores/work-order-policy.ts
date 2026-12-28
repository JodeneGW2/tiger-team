export const WORK_ORDER_QUANTITY_MAX = 20;

export const WORK_ORDER_RECIPE_MAX = 200;

export const WORK_ORDER_NOTE_MAX = 200;

export const WORK_ORDER_MATERIALS = ["have", "partial", "none"] as const;

export type WorkOrderMaterials = typeof WORK_ORDER_MATERIALS[number];

const utf8 = new TextEncoder();

export function isWorkOrderText(text: string): boolean {
  return !/[\p{Cc}\p{Cs}]/u.test(text);
}

export function fitsWorkOrderBytes(text: string, max: number): boolean {
  return utf8.encode(text).length <= max;
}

export function workOrderRecipeRef(recipe: { readonly profession: string; readonly recipe_key: string }): string {
  return `${recipe.profession}:${recipe.recipe_key}`;
}
