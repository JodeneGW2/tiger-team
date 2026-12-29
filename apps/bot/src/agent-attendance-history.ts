import * as Effect from "effect/Effect";
import type { HistoryQuery } from "./capabilities/raid-officer.ts";
import { Temporal } from "@js-temporal/polyfill";
import * as Schema from "effect/Schema";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { RAIDING_RANKS } from "./capabilities/planner.ts";
import { raidLabel } from "./raid-label.ts";
import { gameNames } from "@tiger/core/game-name";
import { D1Failed } from "./stores/d1.ts";
import { MemberKeyStore } from "./stores/member-key-store.ts";
import { RaidViewStore } from "./stores/raid-view-store.ts";

const HISTORY_PAGE = 40;

export interface ObservedLevel {
  readonly level: number;
  readonly observedAt: string;
}

export type ObservedLevels = ReadonlyMap<number, ObservedLevel>;

export const levelNumber = (levels: ObservedLevels, characterId: number | null): number | null =>
  characterId === null ? null : levels.get(characterId)?.level ?? null;

export function levelsObservedAt(levels: ObservedLevels): string | null {
  for (const level of levels.values()) return level.observedAt;

  return null;
}

const unrecordedRaidSchema = Schema.Struct({
  starts_at: Schema.String,
  title: Schema.String,
  instance: Schema.String,
});

const historySummarySchema = Schema.Struct({
  total: Schema.Int,
  unmarked_members: Schema.Int,
  unreadable_members: Schema.Int,
  held_back: Schema.Int,
  no_role: Schema.Int,
  raids: Schema.Int,
  with_record: Schema.Int,
  running: Schema.Int,
  without_record: Schema.Array(unrecordedRaidSchema),
});

const decodeHistorySummary = Schema.decodeUnknownSync(historySummarySchema);

const RAIDING_RANKS_JSON = JSON.stringify([...RAIDING_RANKS]);

function guildDayStart(date: string, plusDays: number): string {
  return new Date(Temporal.PlainDate.from(date).add({ days: plusDays }).toZonedDateTime({ timeZone: GUILD_TIME_ZONE, plainTime: "00:00" }).epochMilliseconds).toISOString();
}

const count = (total: number, one: string, many: string): string => `${total} ${total === 1 ? one : many}`;

export function readAttendanceHistory(query: HistoryQuery, now: string) {
  return Effect.gen(function* () {
    const from = query.from === undefined ? null : guildDayStart(query.from, 0);
    const to = query.to === undefined ? null : guildDayStart(query.to, 1);
    const roles = query.role === undefined ? null : JSON.stringify(query.role === "dps" ? ["melee", "ranged"] : [query.role]);
    const signup = query.signup === undefined ? null : JSON.stringify(query.signup);

    const [history, levels] = yield* Effect.all([
      Effect.flatMap(RaidViewStore, store => store.readAttendanceHistory({
        now,
        from,
        to,
        rolesJson: roles,
        forRaidId: query.forRaid?.id ?? null,
        signupJson: signup,
        minAttended: query.minAttended ?? null,
        maxAttended: query.maxAttended ?? null,
        raidingRanksJson: RAIDING_RANKS_JSON,
        offset: query.offset,
        limit: HISTORY_PAGE,
      })),
      Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()),
    ], { concurrency: "unbounded" });

    const rawSummary = history[0]?.s;

    const summary = rawSummary === undefined || rawSummary === null
      ? null
      : yield* Effect.try({
        try: () => decodeHistorySummary(JSON.parse(rawSummary)),
        catch: cause => new D1Failed({ operation: "agent-attendance-history.decodeSummary", cause }),
      });

    const members = [];

    for (const row of history) {
      if (
        row.name === null
        || row.attended === null
        || row.absences === null
        || row.unreadable === null
        || row.fill_ins === null
        || row.missing === null
      ) continue;

      members.push({
        ...gameNames(row.name, row.character),
        class: row.class,
        spec: row.spec,
        role: row.role,
        level: levelNumber(levels, row.character_id),
        attended: row.attended,
        recordedAbsences: row.absences,
        missingMarks: row.missing,
        reserveFillIns: row.fill_ins,
        unreadableRows: row.unreadable > 0 ? row.unreadable : undefined,
        signup: row.signup ?? undefined,
      });
    }

    const total = summary?.total ?? 0;
    const raids = summary?.raids ?? 0;
    const withoutRecord = raids - (summary?.with_record ?? 0);
    const running = summary?.running ?? 0;
    const unmarked = summary?.unmarked_members ?? 0;
    const unreadable = summary?.unreadable_members ?? 0;
    const heldBack = summary?.held_back ?? 0;
    const noRole = summary?.no_role ?? 0;
    const next = query.offset + members.length;
    const nextOffset = next < total ? next : null;

    const gaps = [
      ...raids === 0 ? ["No started raid is in this scope, so there is no attendance history at all."] : [],
      ...withoutRecord > 0 ? [`${count(withoutRecord, "raid has", "raids have")} no attendance record, of ${raids}. Counts are low for anyone who attended ${withoutRecord === 1 ? "it" : "one of them"}.`] : [],
      ...running > 0 ? [`${count(running, "raid is", "raids are")} still running, so the record can change.`] : [],
      ...heldBack > 0 ? [`${count(heldBack, "member has", "members have")} a row with a status this tool cannot read, so their count may be higher. They are left out of this list.`] : [],
      ...unreadable > 0 ? [`${count(unreadable, "listed member has", "listed members have")} a row with a status this tool cannot read (unreadableRows), so their count is a floor.`] : [],
      ...unmarked > 0 ? [`${count(unmarked, "member was", "members were")} confirmed (in or late) for a raid with no attendance row for them (missingMarks). That shows nothing either way.`] : [],
      ...noRole > 0 ? [`${count(noRole, "raiding member has", "raiding members have")} no active main with a role, so a role filter cannot place them.`] : [],
      ...total > 0 && members.length === 0 ? ["The offset is past the last match."] : [],
      ...nextOffset === null ? [] : [`This is ${members.length} of ${total} matches. Call again with offset ${nextOffset} for the rest.`],
    ];

    return {
      basis: "Recorded attendance only, across all characters. A count is not proof of who raided or never raided. Report coverage. Missing marks are unknown. For levels, null is unknown and never a reason to skip someone.",
      scope: {
        raids: "official raids only",
        from: query.from,
        to: query.to,
        role: query.role,
        minAttended: query.minAttended,
        maxAttended: query.maxAttended,
        signupRaid: query.forRaid === undefined ? undefined : raidLabel(query.forRaid),
        signupFilter: query.signup,
      },
      coverage: { raids, withRecord: raids - withoutRecord, withoutRecord, withoutRecordRaids: (summary?.without_record ?? []).map(raidLabel) },
      levelsObservedAt: levelsObservedAt(levels),
      matches: total,
      page: { offset: query.offset, returned: members.length, nextOffset },
      members,
      complete: gaps.length === 0,
      gaps,
    };
  });
}
