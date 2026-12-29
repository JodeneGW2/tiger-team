import { sha256Hex } from "@tiger/core/crypto";
import { prizedListOf, type PrizedList } from "../stores/qm-items-store.ts";

export const QUALITY_NAMES: ReadonlyMap<number, string> = new Map([
  [0, "Poor"],
  [1, "Common"],
  [2, "Uncommon"],
  [3, "Rare"],
  [4, "Epic"],
  [5, "Legendary"],
  [6, "Artifact"],
  [7, "Heirloom"],
]);

export function dataLuaEntries(list: PrizedList): readonly (number | string)[] {
  return [...list.ids, ...list.names];
}

export function prizedVersion(list: PrizedList): Promise<string> {
  const text = dataLuaEntries(prizedListOf(list.ids, list.names)).map(String).join("\n");

  return sha256Hex(text, 8);
}
