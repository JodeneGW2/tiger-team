import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readCraftCache, readTooltipResponse, type Answer } from "./craft-item-inputs.ts";

const TOOLTIP = "https://nether.wowhead.com/forever/tooltip/spell/";

const ITEM_FLAGS = "https://wago.tools/db2/ItemSparse/csv?build=1.60.1.71542";

const NO_DISENCHANT = 0x8000;

const ARMOR_SLOTS = new Set(["Head", "Neck", "Shoulder", "Back", "Chest", "Wrist", "Hands", "Waist", "Legs", "Feet", "Finger", "Trinket", "Shield", "Held In Off-hand", "Off Hand", "Relic"]);

const MADE_ITEM = /<span class="q(\d)"><a href="\/forever\/item=(\d+)[^"]*">([^<]+)<\/a><\/span>(?: \((\d+)(?:-\d+)?\))?/u;

function request(url: string): Promise<Response> {
  return fetch(url, { headers: { "User-Agent": "recipe-data-script" }, signal: AbortSignal.timeout(60_000) });
}

async function read(id: number): Promise<Answer> {
  return readTooltipResponse(id, await request(`${TOOLTIP}${id}`));
}

function decode(text: string): string {
  return text.replaceAll("&nbsp;", " ").replaceAll("&#39;", "'").replaceAll("&quot;", "\"").replaceAll("&amp;", "&");
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [[]];

  for (const [, quoted, plain, end] of text.matchAll(/(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r?\n|$)/gu)) {
    rows.at(-1)?.push(quoted ?? plain ?? "");

    if (end !== ",") rows.push([]);
  }

  return rows.filter(row => row.length > 1);
}

async function noDisenchantItems(): Promise<Set<number>> {
  const response = await request(ITEM_FLAGS);

  if (!response.ok) throw new Error(`Stopped: HTTP ${response.status} for the item table`);
  const [header = [], ...rows] = csvRows(await response.text());
  const id = header.indexOf("ID");
  const flags = header.indexOf("Flags_0");

  if (id < 0 || flags < 0) throw new Error("The item table has no ID or Flags_0 column");

  return new Set(rows.filter(row => Number(row[flags]) & NO_DISENCHANT).map(row => Number(row[id])));
}

function parse(answer: Answer, noDisenchant: ReadonlySet<number>) {
  const made = MADE_ITEM.exec(answer.tooltip);

  if (made === null) return null;
  const [, quality, item, rawName, count] = made;
  const itemId = Number(item);
  const rest = answer.tooltip.slice(made.index);
  const text = rest.replace(/<!--.*?-->/gsu, "");
  const slot = /<table width="100%"><tr><td>([^<]+)<\/td>/u.exec(text)?.[1] ?? "";

  const gearOf = () => {
    if (noDisenchant.has(itemId)) return "none";

    if (rest.includes("<!--dmg-->")) return "weapon";

    return ARMOR_SLOTS.has(slot) ? "armor" : "none";
  };

  const gear = gearOf();
  const name = decode(rawName ?? "");

  return { itemId, made: Math.max(1, Number(count ?? 1)), quality: Number(quality), itemLevel: Number(/Item Level (\d+)/u.exec(text)?.[1] ?? 0), gear, bindsOnPickup: text.includes("Binds when picked up"), name };
}

const [idsFile = "", cacheFile = ""] = process.argv.slice(2);

if (idsFile === "" || cacheFile === "") throw new Error("Usage: node build-craft-items.ts <recipe-ids-file> <cache-file>");

const ids = [...new Set(readFileSync(idsFile, "utf8").split(/[\s,]+/u).filter(Boolean).map(Number))].sort((a, b) => a - b);

if (ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error("The ids file must have only recipe ids");

const answers = readCraftCache(cacheFile);

const waiting = ids.filter(id => !answers.has(id));

let stopped = false;

async function worker(): Promise<void> {
  for (let id = waiting.shift(); id !== undefined && !stopped; id = waiting.shift()) {
    const answer = await read(id).catch((error: Error) => {
      stopped = true;
      throw error;
    });

    answers.set(id, answer);
    appendFileSync(cacheFile, `${JSON.stringify(answer)}\n`);
    await pause(300);
  }
}

await Promise.all([worker(), worker()]);

const noDisenchant = await noDisenchantItems();

const rows: string[] = [];

const noAnswer: number[] = [];

const noItem: string[] = [];

const otherName: string[] = [];

for (const id of ids) {
  const answer = answers.get(id);

  if (answer === undefined || answer.name === null) {
    noAnswer.push(id);
    continue;
  }

  const item = parse(answer, noDisenchant);

  if (item === null) {
    noItem.push(`${id} ${answer.name}`);
    continue;
  }

  if (item.name !== answer.name) otherName.push(`${id} ${answer.name} -> ${item.name}`);
  rows.push(`  ${JSON.stringify([id, item.itemId, item.made, item.quality, item.itemLevel, item.gear, item.bindsOnPickup, item.name])},`);
}

writeFileSync(fileURLToPath(new URL("../src/capabilities/craft-items-data.ts", import.meta.url)), `export type CraftGear = "armor" | "weapon" | "none";

export const CRAFT_ITEM_ROWS: readonly (readonly [recipeId: number, itemId: number, made: number, quality: number, itemLevel: number, gear: CraftGear, bindsOnPickup: boolean, name: string])[] = [
${rows.join("\n")}
];
`);

console.log(`${ids.length} ids, ${rows.length} items written.`);

console.log(`No answer (${noAnswer.length}): ${noAnswer.join(", ") || "none"}`);

console.log(`No made item (${noItem.length}): ${noItem.join("; ") || "none"}`);

console.log(`Item name differs from recipe name (${otherName.length}): ${otherName.join("; ") || "none"}`);
