import { sha256Hex } from "@tiger/core/crypto";
import * as Schema from "effect/Schema";
import { crewRaiders, type CrewRaider } from "@tiger/core/crews";
import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import type { PublicRosterSent } from "./stores/public-store.ts";
import { SEAT_ROLES, type ClassSlug, type SeatRole } from "@tiger/core/seat-board";

export const SEAT_BOARD_TEMPLATE_VERSION = 6;

const OPEN_CELL = "▢";

export const ROW_NAMES: Readonly<Record<SeatRole, string>> = { tank: "Tanks", healer: "Healers", melee: "Melee", ranged: "Ranged" };

export const CLASS_NAMES: Readonly<Record<ClassSlug, string>> = {
  warrior: "Warrior", paladin: "Paladin", hunter: "Hunter", rogue: "Rogue", priest: "Priest", shaman: "Shaman", mage: "Mage", warlock: "Warlock", druid: "Druid",
};

export type SeatBoardSource = Pick<PublicRosterSent, "characters" | "crews" | "classes_by_role" | "preferred_by_role">;

export type ClassEmoji = ReadonlyMap<ClassSlug, string>;

export type SeatBoardContent = { readonly content: string } | { readonly missing: readonly ClassSlug[] };

export const guildEmojiSchema = Schema.Array(Schema.Struct({
  id: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  animated: Schema.optional(Schema.Boolean),
}));

export type GuildEmoji = (typeof guildEmojiSchema.Type)[number];

export function classEmoji(guildEmojis: readonly GuildEmoji[]): ClassEmoji {
  const map = new Map<ClassSlug, string>();

  for (const slug of CHARACTER_CLASSES) {
    const emoji = guildEmojis.find(entry => entry.name === `tt_${slug}` && entry.id !== null);

    if (emoji !== undefined && emoji.id !== null) map.set(slug, `<${emoji.animated === true ? "a" : ""}:${emoji.name}:${emoji.id}>`);
  }

  return map;
}

function classList(slugs: readonly ClassSlug[]): string {
  return slugs.map(slug => CLASS_NAMES[slug]).join(", ");
}

function roleNote(source: SeatBoardSource, role: SeatRole): string {
  const preferred = source.preferred_by_role[role];
  const taken = classList(source.classes_by_role[role]);

  return `-# ${ROW_NAMES[role]}: ${preferred === undefined ? taken : `${taken} · prefer ${preferred}`}`;
}

function seatHolders(raiders: readonly CrewRaider[], crew: string, role: SeatRole): CrewRaider[] {
  return raiders
    .filter(raider => raider.crew === crew && raider.role === role)
    .sort((a, b) => CHARACTER_CLASSES.indexOf(a.class) - CHARACTER_CLASSES.indexOf(b.class) || a.first_name.localeCompare(b.first_name) || a.last_name.localeCompare(b.last_name));
}

const MESSAGE_LIMIT = 2_000;

const ROW_EMOJI_CAPS: readonly number[] = [Infinity, 12, 8, 4, 0];

interface BoardRow {
  readonly role: SeatRole;
  readonly cells: readonly string[];
  readonly seats: number;
}

interface BoardCrew {
  readonly name: string;
  readonly rows: readonly BoardRow[];
}

function rowText(row: BoardRow, cap: number): string {
  const shown = row.cells.slice(0, cap);
  const hidden = cap > 0 && row.cells.length > cap ? ` +${row.cells.length - cap}` : "";
  const open = Math.max(0, row.seats - row.cells.length);

  return `${ROW_NAMES[row.role]}:${shown.length > 0 ? ` ${shown.join("")}` : ""}${hidden}${` ${OPEN_CELL}`.repeat(open)} ${row.cells.length}/${row.seats}`;
}

export interface BoardLinks {
  readonly apply: string;
  readonly team: string;
}

function fitted(render: (cap: number) => string): SeatBoardContent {
  for (const cap of ROW_EMOJI_CAPS) {
    const content = render(cap);

    if (content.length <= MESSAGE_LIMIT) return { content };
  }

  return { content: render(0) };
}

function classCell(emoji: ClassEmoji, missing: ClassSlug[], slug: ClassSlug): string {
  const markup = emoji.get(slug);

  if (markup === undefined && !missing.includes(slug)) missing.push(slug);

  return markup ?? "";
}

function pendingBoard(raiders: readonly CrewRaider[], emoji: ClassEmoji, footer: readonly string[]): SeatBoardContent {
  const missing: ClassSlug[] = [];

  const rows = SEAT_ROLES.map(role => ({
    role,
    cells: raiders.filter(raider => raider.role === role)
      .sort((a, b) => CHARACTER_CLASSES.indexOf(a.class) - CHARACTER_CLASSES.indexOf(b.class) || a.first_name.localeCompare(b.first_name))
      .map(raider => classCell(emoji, missing, raider.class)),
  }));

  if (missing.length > 0) return { missing };

  const row = (cells: readonly string[], cap: number) => `${cells.slice(0, cap).join("")}${cap > 0 && cells.length > cap ? ` +${cells.length - cap}` : ""}`;

  return fitted(cap => ["**The team**", `Crews are not set yet. ${raiders.length} ${raiders.length === 1 ? "raider" : "raiders"} so far.`,
    ...rows.map(entry => `${ROW_NAMES[entry.role]}: ${entry.cells.length > 0 && cap > 0 ? `${row(entry.cells, cap)} ` : ""}${entry.cells.length}`), ...footer].join("\n"));
}

export function seatBoardContent(source: SeatBoardSource, emoji: ClassEmoji, updatedUnix: number, links: BoardLinks): SeatBoardContent {
  const raiders = crewRaiders(source.characters);
  const footer = [`Full roster: <${links.team}>`, `Apply: <${links.apply}>`, `Updated <t:${updatedUnix}:f>`];

  if (!raiders.some(raider => raider.crew !== null)) return pendingBoard(raiders, emoji, footer);

  const missing: ClassSlug[] = [];
  const looking: SeatRole[] = [];

  const crews: BoardCrew[] = source.crews.map(crew => ({
    name: crew.name,
    rows: crew.seats.map(seats => {
      const holders = seatHolders(raiders, crew.slug, seats.role);

      const cells = holders.map(holder => classCell(emoji, missing, holder.class));

      if (seats.raid_seats > holders.length && !looking.includes(seats.role)) looking.push(seats.role);

      return { role: seats.role, cells, seats: seats.raid_seats };
    }),
  }));

  if (missing.length > 0) return { missing };

  const tail: string[] = [];
  const placing = raiders.filter(raider => raider.crew === null).length;

  if (placing > 0) tail.push(`Placing soon: ${placing}`);

  const wanted = SEAT_ROLES.filter(role => looking.includes(role));

  if (wanted.length > 0) tail.push(`Looking for: ${wanted.map(role => ROW_NAMES[role]).join(", ")}`, ...wanted.map(role => roleNote(source, role)));

  tail.push(...footer);

  const render = (cap: number) => ["**The team**", ...crews.flatMap(crew => [
    `**${crew.name}** · ${crew.rows.reduce((total, row) => total + row.cells.length, 0)}/${crew.rows.reduce((total, row) => total + row.seats, 0)}`,
    ...crew.rows.map(row => rowText(row, cap)),
  ]), ...tail].join("\n");

  return fitted(render);
}

export async function seatBoardFingerprint(source: SeatBoardSource): Promise<string> {
  const text = JSON.stringify({
    version: SEAT_BOARD_TEMPLATE_VERSION,
    seats: source.crews.map(crew => [crew.slug, crew.name, crew.seats.map(seats => [seats.role, seats.raid_seats])]),
    raiders: crewRaiders(source.characters).map(raider => [raider.crew, raider.role, raider.class, raider.first_name, raider.last_name]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    classes: SEAT_ROLES.map(role => [role, source.classes_by_role[role]]),
    preferred: SEAT_ROLES.map(role => [role, source.preferred_by_role[role] ?? null]),
  });

  return sha256Hex(text);
}
