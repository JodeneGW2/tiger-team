import type { SeatRole } from "@tiger/core/seat-board";

export const FIXTURE_PREFIX = "70";

type Rank = "gm" | "officer" | "raider";

interface FixtureMember {
  readonly key: string;
  readonly name: string;
  readonly rank: Rank | "guest";
  readonly duties: readonly string[];
  readonly character: { readonly name: string; readonly class: string; readonly spec: string; readonly role: SeatRole } | null;
}

function snowflake(kind: number, number: number): string {
  return `${FIXTURE_PREFIX}${kind}${String(number).padStart(16, "0")}`;
}

export const GUILD_ID = snowflake(0, 1);

export const BOT_ID = snowflake(0, 2);

export const MEMBERS: readonly FixtureMember[] = [
  { key: "m01", name: "Aldwyn Marsh", rank: "gm", duties: [], character: { name: "Aldwyn", class: "Paladin", spec: "Protection", role: "tank" } },
  { key: "m02", name: "Brindle Oakes", rank: "officer", duties: ["raid_lead"], character: { name: "Brindle", class: "Rogue", spec: "Combat", role: "melee" } },
  { key: "m03", name: "Cassia Thorn", rank: "officer", duties: ["tank_lead"], character: { name: "Cassia", class: "Warrior", spec: "Protection", role: "tank" } },
  { key: "m04", name: "Dorian Pike", rank: "officer", duties: ["healing_lead"], character: { name: "Dorian", class: "Priest", spec: "Discipline", role: "healer" } },
  { key: "m05", name: "Elowen Reed", rank: "officer", duties: ["logistics"], character: { name: "Elowen", class: "Druid", spec: "Restoration", role: "healer" } },
  { key: "m06", name: "Fenwick Hale", rank: "officer", duties: ["recruitment"], character: { name: "Fenwick", class: "Mage", spec: "Fire", role: "ranged" } },
  { key: "m07", name: "Garrick Lowe", rank: "raider", duties: [], character: { name: "Garrick", class: "Warlock", spec: "Destruction", role: "ranged" } },
  { key: "m08", name: "Hesper Quill", rank: "raider", duties: [], character: { name: "Hesper", class: "Shaman", spec: "Restoration", role: "healer" } },
  { key: "m09", name: "Iolo Brandt", rank: "raider", duties: [], character: { name: "Iolo", class: "Hunter", spec: "Beast Mastery", role: "ranged" } },
  { key: "m10", name: "Jessamy Crowe", rank: "raider", duties: [], character: { name: "Jessamy", class: "Priest", spec: "Holy", role: "healer" } },
  { key: "m11", name: "Kestrel Voss", rank: "raider", duties: [], character: { name: "Kestrel", class: "Druid", spec: "Feral", role: "melee" } },
  { key: "m12", name: "Lorcan Ash", rank: "raider", duties: [], character: { name: "Lorcan", class: "Warrior", spec: "Arms", role: "melee" } },
  { key: "m13", name: "Marisol Dunn", rank: "raider", duties: [], character: { name: "Marisol", class: "Paladin", spec: "Holy", role: "healer" } },
  { key: "m14", name: "Nerys Flint", rank: "raider", duties: [], character: { name: "Nerys", class: "Mage", spec: "Frost", role: "ranged" } },
  { key: "m15", name: "Osric Vale", rank: "raider", duties: [], character: { name: "Osric", class: "Warlock", spec: "Affliction", role: "ranged" } },
  { key: "m16", name: "Perrin Moss", rank: "raider", duties: [], character: { name: "Perrin", class: "Shaman", spec: "Enhancement", role: "melee" } },
  { key: "m17", name: "Quillon Rae", rank: "raider", duties: [], character: { name: "Quillon", class: "Rogue", spec: "Assassination", role: "melee" } },
  { key: "m18", name: "Rosalind Fey", rank: "raider", duties: [], character: { name: "Rosalind", class: "Hunter", spec: "Marksmanship", role: "ranged" } },
  { key: "m19", name: "Sorrel Knox", rank: "raider", duties: [], character: { name: "Sorrel", class: "Druid", spec: "Balance", role: "ranged" } },
  { key: "m20", name: "Tamsin Wick", rank: "raider", duties: [], character: { name: "Tamsin", class: "Warrior", spec: "Protection", role: "tank" } },
  { key: "m21", name: "Ulric Dale", rank: "raider", duties: [], character: { name: "Ulric", class: "Paladin", spec: "Retribution", role: "melee" } },
  { key: "m22", name: "Vesper Lane", rank: "raider", duties: [], character: { name: "Vesper", class: "Priest", spec: "Shadow", role: "ranged" } },
  { key: "g01", name: "Wren Holloway", rank: "guest", duties: [], character: null },
  { key: "g02", name: "Yarrow Finch", rank: "guest", duties: [], character: null },
  { key: "g03", name: "Zephyr Cole", rank: "guest", duties: [], character: null },
];

interface FixtureRole {
  readonly key: string;
  readonly name: string;
  readonly position: number;
  readonly permissions: readonly string[];
  readonly managed: boolean;
}

export const ROLES: readonly FixtureRole[] = [
  { key: "everyone", name: "@everyone", position: 0, permissions: ["VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY"], managed: false },
  { key: "raid-lead", name: "Raid Lead", position: 1, permissions: [], managed: false },
  { key: "tank-lead", name: "Tank Lead", position: 1, permissions: [], managed: false },
  { key: "healing-lead", name: "Healing Lead", position: 1, permissions: [], managed: false },
  { key: "server-admin", name: "Server Admin", position: 2, permissions: [], managed: false },
  { key: "reserve", name: "Reserve", position: 3, permissions: [], managed: false },
  { key: "trial", name: "Trial", position: 4, permissions: [], managed: false },
  { key: "member", name: "Member", position: 5, permissions: [], managed: false },
  { key: "raider", name: "Raider", position: 6, permissions: [], managed: false },
  { key: "founding", name: "Founding Member", position: 7, permissions: [], managed: false },
  { key: "officer", name: "Officer", position: 8, permissions: ["MANAGE_MESSAGES"], managed: false },
  { key: "bot", name: "Tiger Team", position: 9, permissions: ["MANAGE_CHANNELS", "MANAGE_ROLES", "KICK_MEMBERS", "BAN_MEMBERS", "MODERATE_MEMBERS", "MANAGE_NICKNAMES", "MANAGE_MESSAGES"], managed: true },
  { key: "gm", name: "Guild Master", position: 10, permissions: ["MANAGE_MESSAGES"], managed: false },
];

interface FixtureChannel {
  readonly key: string;
  readonly name: string;
  readonly type: "text" | "voice" | "category";
  readonly parent: string | null;
  readonly access: "everyone" | "officers" | "gm";
}

export const CHANNELS: readonly FixtureChannel[] = [
  { key: "community", name: "Community", type: "category", parent: null, access: "everyone" },
  { key: "raids", name: "Raids", type: "category", parent: null, access: "everyone" },
  { key: "officers", name: "Officers", type: "category", parent: null, access: "officers" },
  { key: "welcome", name: "welcome", type: "text", parent: "community", access: "everyone" },
  { key: "announcements", name: "announcements", type: "text", parent: "community", access: "everyone" },
  { key: "general", name: "general", type: "text", parent: "community", access: "everyone" },
  { key: "events", name: "events", type: "text", parent: "community", access: "everyone" },
  { key: "barrens", name: "barrens", type: "text", parent: "community", access: "everyone" },
  { key: "music", name: "music", type: "text", parent: "community", access: "everyone" },
  { key: "raid", name: "raid", type: "text", parent: "raids", access: "everyone" },
  { key: "prep", name: "prep", type: "text", parent: "raids", access: "everyone" },
  { key: "review", name: "review", type: "text", parent: "raids", access: "everyone" },
  { key: "raid-voice", name: "Raid Voice", type: "voice", parent: "raids", access: "everyone" },
  { key: "officers-chat", name: "officers", type: "text", parent: "officers", access: "officers" },
  { key: "bot-log", name: "bot-log", type: "text", parent: "officers", access: "officers" },
  { key: "application-archive", name: "application-archive", type: "text", parent: "officers", access: "gm" },
];

type RaidVariant = "base" | "empty" | "one_raid" | "dst_week";

export function raidSchedule(variant: RaidVariant): readonly { readonly name: string; readonly startsAt: string; readonly endsAt: string }[] {
  const raid = (startsAt: string) => ({ name: "Hyjal Summit", startsAt, endsAt: new Date(Date.parse(startsAt) + 2 * 3_600_000).toISOString() });

  switch (variant) {
    case "empty": return [];
    case "one_raid": return [raid("2026-12-14T02:00:00.000Z")];
    case "dst_week": return [raid("2026-10-29T01:00:00.000Z"), raid("2026-11-02T02:00:00.000Z"), raid("2026-11-05T02:00:00.000Z")];
    case "base": return [raid("2026-12-14T02:00:00.000Z"), raid("2026-12-17T02:00:00.000Z"), raid("2026-12-21T02:00:00.000Z")];
  }
}

const KINDS = { member: 1, channel: 2, role: 3, category: 2 } as const;

export function fixtureId(ref: string): string {
  const [kind, key] = ref.split(".");

  if (kind === "member") {
    const index = MEMBERS.findIndex(item => item.key === key);

    if (index >= 0) return snowflake(KINDS.member, index + 1);
  }

  if (kind === "channel" || kind === "category") {
    const index = CHANNELS.findIndex(item => item.key === key && (item.type === "category") === (kind === "category"));

    if (index >= 0) return snowflake(KINDS.channel, index + 1);
  }

  if (kind === "role") {
    const index = ROLES.findIndex(item => item.key === key);

    if (index >= 0) return snowflake(KINDS.role, index + 1);
  }

  throw new Error(`The fixture guild has no ${ref}`);
}

export function allRefs(): readonly string[] {
  return [
    ...MEMBERS.map(item => `member.${item.key}`),
    ...CHANNELS.map(item => `${item.type === "category" ? "category" : "channel"}.${item.key}`),
    ...ROLES.map(item => `role.${item.key}`),
  ];
}
