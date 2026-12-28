import { CODE, FakeWcl, QUOTA, testFight, reportBody, type Json } from "../warcraftlogs-fixture.ts";

export const LOG_REVIEW_CHANNEL = "channel.review";

export const BOSS = 77;

export const ADD = 73;

export const JUDGEMENT = 20_271;

export const CURSE = 11_708;

export const PLAYERS = { ulric: 11, garrick: 12, osric: 13, marisol: 14, aldwyn: 15 } as const;

const ACTORS = [
  { id: BOSS, name: "Rage Winterchill", type: "NPC", subType: "Boss" },
  { id: ADD, name: "Gloomlurker", type: "NPC", subType: "NPC" },
  { id: PLAYERS.ulric, name: "Ulric", type: "Player", subType: "Paladin" },
  { id: PLAYERS.garrick, name: "Garrick", type: "Player", subType: "Warlock" },
  { id: PLAYERS.osric, name: "Osric", type: "Player", subType: "Warlock" },
  { id: PLAYERS.aldwyn, name: "Aldwyn", type: "Player", subType: "Paladin" },
  { id: PLAYERS.marisol, name: "Marisol", type: "Player", subType: "Paladin" },
];

const FIGHTS = [testFight(1, 0, "Trash", true, 60, 120, 0), testFight(21, 601, "Rage Winterchill", false, 600, 180, 12.2), testFight(22, 601, "Rage Winterchill", true, 1_500, 252, 0)];

type Event = Readonly<Record<string, Json>> & { readonly fight: number; readonly dataType: string; readonly ability: number };

const mark = (fight: number, type: string, source: number, target: number, instance: number, ability: number, at: number): Event =>
  ({ fight, dataType: "Debuffs", ability, type, sourceID: source, targetID: target, targetInstance: instance, abilityGameID: ability, timestamp: at });

const EVENTS: readonly Event[] = [
  mark(21, "applydebuff", PLAYERS.marisol, BOSS, 1, JUDGEMENT, 610_000),
  mark(21, "refreshdebuff", 0, BOSS, 1, JUDGEMENT, 640_000),
  mark(22, "applydebuff", PLAYERS.marisol, BOSS, 1, JUDGEMENT, 1_510_000),
  mark(22, "refreshdebuff", PLAYERS.ulric, BOSS, 1, JUDGEMENT, 1_540_000),
  { fight: 21, dataType: "Casts", ability: JUDGEMENT, type: "cast", sourceID: PLAYERS.aldwyn, targetID: BOSS, targetInstance: 1, abilityGameID: JUDGEMENT, timestamp: 620_000 },
  { fight: 22, dataType: "Casts", ability: JUDGEMENT, type: "cast", sourceID: PLAYERS.aldwyn, targetID: ADD, targetInstance: 5, abilityGameID: JUDGEMENT, timestamp: 1_520_000 },
  mark(22, "applydebuff", PLAYERS.garrick, ADD, 5, CURSE, 1_514_000),
  mark(22, "refreshdebuff", PLAYERS.osric, ADD, 5, CURSE, 1_530_000),
  mark(22, "applydebuff", PLAYERS.osric, ADD, 6, CURSE, 1_556_000),
];

const UPTIME = [
  { fight: 21, name: "Judgement of Light", guid: JUDGEMENT, totalUptime: 150_000, totalUses: 2 },
  { fight: 22, name: "Judgement of Light", guid: JUDGEMENT, totalUptime: 240_000, totalUses: 2 },
  { fight: 22, name: "Curse of Weakness", guid: CURSE, totalUptime: 100_000, totalUses: 3 },
];

const word = (text: string, name: string) => new RegExp(`\\b${name}:\\s*(\\$?\\w+)`, "u").exec(text)?.[1];

const toFiniteNumber = (value: Json | undefined): number => {
  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

const numeric = (text: string, name: string, variables: Readonly<Record<string, Json>>): number | undefined => {
  const raw = word(text, name);
  const value = raw?.startsWith("$") === true ? variables[raw.slice(1)] : raw;

  return value === undefined ? undefined : toFiniteNumber(value);
};

const FIELD = /(?:\b(\w+)\s*:\s*)?\b(events|table|fights|masterData)\b/gu;

function fieldValue(field: string, args: string, variables: Readonly<Record<string, Json>>): Json {
  const fight = toFiniteNumber(/fightIDs:\s*\[\s*(\$?\w+)/u.exec(args)?.[1]?.replace(/^\$(\w+)$/u, (_all, name: string) => String(variables[name])));
  const kind = word(args, "dataType");

  if (field === "masterData") return { actors: ACTORS };

  if (field === "fights") return FIGHTS.map(item => ({ id: item.id, startTime: item.startTime, endTime: item.endTime, enemyNPCs: item.id === 22 ? [{ id: ADD, instanceCount: 2 }] : [] }));

  if (field === "table") return { data: { auras: UPTIME.flatMap(({ fight: at, name, guid, totalUptime, totalUses }) => at === fight && kind === "Debuffs" ? [{ name, guid, totalUptime, totalUses }] : []) } };
  const ability = numeric(args, "abilityID", variables);
  const target = numeric(args, "targetID", variables);

  return { data: EVENTS.flatMap(({ fight: at, dataType, ability: spell, ...row }) => at === fight && dataType === kind && (ability === undefined || spell === ability) && (target === undefined || row["targetID"] === target) ? [row] : []), nextPageTimestamp: null };
}

const reportFor = (query: string, variables: Readonly<Record<string, Json>>) =>
  Object.fromEntries(Array.from(query.matchAll(FIELD), match => [match[1] ?? match[2] ?? "", fieldValue(match[2] ?? "", query.slice(match.index, match.index + 700), variables)]));

export function raidLogFake(start: number): FakeWcl {
  const wcl = new FakeWcl().standard();

  wcl.on("ReportFights", variables => ({ reportData: { report: variables["code"] === CODE ? reportBody(CODE, { start, end: start + 3_600_000, fights: FIGHTS }) : null }, rateLimitData: QUOTA }));
  wcl.on("Query", variables => ({ reportData: { report: reportFor(wcl.calls.at(-1)?.query ?? "", variables) }, rateLimitData: QUOTA }));

  return wcl;
}

