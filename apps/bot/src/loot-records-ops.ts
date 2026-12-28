import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { LootCaller, LootIncidents, type CallerLootIncidentsRead } from "./capabilities/loot.ts";
import { bullets, fitRows } from "./discord-format.ts";
import { isActiveMember } from "./domain/members.ts";
import { D1Failed } from "./stores/d1.ts";
import { MANUAL_INCIDENT_LABELS, type IncidentKind } from "./stores/incident-kinds.ts";
import {
  LootRecordsStore,
  mapLootRecordsError,
  MAX_MEMBER_LOOT_INCIDENTS_LIMIT,
  type AwardCopy,
  type BenchMark,
  type Incident,
} from "./stores/loot-records-store.ts";

const withLootRecords = <A, R = never>(
  run: (store: LootRecordsStore["Service"]) => Effect.Effect<A, D1Failed, R>,
): Effect.Effect<A, D1Failed, LootRecordsStore | R> =>
  Effect.flatMap(LootRecordsStore, run).pipe(Effect.mapError(mapLootRecordsError));

export const INCIDENT_LABELS: Readonly<Record<IncidentKind, string>> = {
  ...MANUAL_INCIDENT_LABELS,
  conflict: "Not booked",
};

export function incidentLine(incident: Incident): string {
  const playersOf = () => {
    if (incident.fromName !== null) return incident.toName !== null ? ` (${incident.fromName} to ${incident.toName})` : ` (${incident.fromName})`;

    return incident.toName !== null ? ` (to ${incident.toName})` : "";
  };

  const players = playersOf();

  const state = incident.resolution === null ? "open" : `resolved: ${incident.resolution}`;

  return `#${incident.id} ${INCIDENT_LABELS[incident.kind]} · ${incident.itemName}${players} · ${incident.summary} · ${state}`;
}

const COPY_DAY = new Intl.DateTimeFormat("en-US", { timeZone: GUILD_TIME_ZONE, weekday: "short", month: "short", day: "numeric" });

export function copyLine(copy: AwardCopy): string {
  const who = copy.winnerName === null ? "nobody" : copy.winnerName;
  const state = copy.state === "delivered" ? "" : ` (${copy.state})`;

  return `${copy.itemName} · ${copy.boss} · ${who}${state} · ${COPY_DAY.format(new Date(copy.raidStartsAt))}`;
}

export function benchLine(mark: BenchMark): string {
  return `${mark.name}: bench from minute ${mark.fromMinute} to minute ${mark.toMinute} after the scheduled start (${mark.toMinute - mark.fromMinute} min)`;
}

export function listText(title: string, lines: readonly string[], empty: string, limit = 1_900): string {
  if (lines.length === 0) return empty;

  return `${title}\n\n${fitRows(bullets(lines), limit - title.length - 2)}`;
}

export const RECORD_REFUSALS = {
  not_authorized: "Only an officer or the GM records loot incidents and bench marks.",
  invalid: "Pick the award copy or give the item (1 to 100 letters), and say what happened (1 to 500 letters).",
  unknown_copy: "Couldn't find that award copy in that raid. Pick one from the list.",
  missing_raid: "Couldn't find that raid.",
  unknown_member: "That member is not in the guild records.",
} as const;

function readMemberLootIncidentsLines(memberId: string, limit: number): Effect.Effect<CallerLootIncidentsRead, D1Failed, LootRecordsStore> {
  if (memberId.trim().length === 0) {
    return Effect.fail(new D1Failed({ operation: "loot-records.readMemberLootIncidents", cause: new Error("actor must be identified") }));
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMBER_LOOT_INCIDENTS_LIMIT) {
    return Effect.fail(new D1Failed({ operation: "loot-records.readMemberLootIncidents", cause: new Error(`limit must be an integer between 1 and ${MAX_MEMBER_LOOT_INCIDENTS_LIMIT}`) }));
  }

  return withLootRecords(store => store.readMemberLootIncidents({ member_id: memberId }, limit)).pipe(
    Effect.map(result => result.status === "denied"
      ? result
      : { status: "ok", incidents: result.incidents.map(row => ({ ...row, line: incidentLine(row) })) }),
  );
}

export function myLootIncidentsServices(memberId: string): Context.Context<LootCaller | LootIncidents> {
  return Context.make(LootCaller, {
    memberId,
    isActiveMember: isActiveMember(memberId),
  }).pipe(Context.add(LootIncidents, {
    read: limit => readMemberLootIncidentsLines(memberId, limit),
  }));
}
