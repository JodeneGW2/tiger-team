import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { ABSENT_STATUSES, ATTENDED_STATUSES } from "./attendance-spans.ts";
import { eligibleAssignmentSql } from "./assignment-eligibility.ts";
import { heldRaidVisible, raidLeadSql } from "./raid-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";

export interface AttendanceCounts {
  readonly recorded: number;
  readonly confirmed: number;
  readonly logged: number;
}

export interface UnrecordedSignup {
  readonly displayName: string;
  readonly signup: string;
  readonly characterId: number | null;
  readonly characterName: string | null;
  readonly class: string | null;
  readonly spec: string | null;
  readonly role: string | null;
}

export interface PreviousSignup {
  readonly characterId: number | null;
  readonly state: string;
  readonly eventPlace: string | null;
}

export interface HistoryPageRow {
  readonly s: string | null;
  readonly name: string | null;
  readonly character: string | null;
  readonly class: string | null;
  readonly spec: string | null;
  readonly role: string | null;
  readonly character_id: number | null;
  readonly attended: number | null;
  readonly absences: number | null;
  readonly unreadable: number | null;
  readonly fill_ins: number | null;
  readonly missing: number | null;
  readonly signup: string | null;
}

export interface AttendanceHistoryInput {
  readonly now: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly rolesJson: string | null;
  readonly forRaidId: number | null;
  readonly signupJson: string | null;
  readonly minAttended: number | null;
  readonly maxAttended: number | null;
  readonly raidingRanksJson: string;
  readonly offset: number;
  readonly limit: number;
}

export interface AttendanceDetail {
  readonly counts: AttendanceCounts | null;
  readonly unrecorded: readonly UnrecordedSignup[];
}

export interface AssignmentRow<Text extends string | null = string | null> {
  readonly role_text: Text;
  readonly read_at: string | null;
}

export interface OverviewAssignmentRow extends AssignmentRow<string> {
  readonly boss: string;
}

export interface PrepOverview {
  readonly assignments: readonly OverviewAssignmentRow[];
  readonly bosses: readonly string[];
}

const SHOWN_RAIDS = 6;

const quoted = (statuses: readonly string[]): string => statuses.map(status => `'${status}'`).join(", ");

const ATTENDED_SQL = quoted(ATTENDED_STATUSES);

const ABSENT_SQL = quoted(ABSENT_STATUSES);

const KNOWN_SQL = quoted([...ATTENDED_STATUSES, ...ABSENT_STATUSES]);

const HISTORY_SQL = `WITH
scope AS MATERIALIZED (
  SELECT r.id, r.starts_at, r.ends_at, r.title, r.instance,
    EXISTS (SELECT 1 FROM attendance a WHERE a.raid_id = r.id) AS has_record
  FROM raids r
  WHERE r.status <> 'cancelled' AND r.held_until IS NULL AND julianday(r.starts_at) <= julianday(?1) AND r.is_optional = 0
    AND (?2 IS NULL OR julianday(r.starts_at) >= julianday(?2)) AND (?3 IS NULL OR julianday(r.starts_at) < julianday(?3))
),
people AS MATERIALIZED (
  SELECT m.id, m.display_name, c.id AS character_id, c.first_name || ' ' || c.last_name AS character, c.class, NULLIF(c.spec, '') AS spec, c.role
  FROM members m
  LEFT JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
  WHERE m.left_at IS NULL AND m.rank IN (SELECT value FROM json_each(?9))
),
marks AS MATERIALIZED (
  SELECT member_id,
    SUM(CASE WHEN status IN (${ATTENDED_SQL}) THEN n ELSE 0 END) AS attended,
    SUM(CASE WHEN status IN (${ABSENT_SQL}) THEN n ELSE 0 END) AS absences,
    SUM(CASE WHEN status NOT IN (${KNOWN_SQL}) THEN n ELSE 0 END) AS unreadable
  FROM (
    SELECT a.member_id, a.status, COUNT(*) AS n
    FROM scope JOIN attendance a ON a.raid_id = scope.id
    GROUP BY a.member_id, a.status
  )
  GROUP BY member_id
),
signup_marks AS MATERIALIZED (
  SELECT s.member_id,
    SUM(s.state <> 'reserve') AS missing,
    SUM(s.state = 'reserve') AS fill_ins
  FROM scope JOIN signups s ON s.raid_id = scope.id
  LEFT JOIN attendance a ON a.raid_id = s.raid_id AND a.member_id = s.member_id
  WHERE (s.state IN ('in', 'late') AND a.raid_id IS NULL)
     OR (s.state = 'reserve' AND a.status IN (${ATTENDED_SQL}))
  GROUP BY s.member_id
),
rows AS MATERIALIZED (
  SELECT p.id, p.display_name AS name, p.character, p.class, p.spec, p.role, p.character_id,
    CASE WHEN ?5 IS NULL THEN NULL ELSE COALESCE(u.state, 'none') END AS signup,
    COALESCE(k.attended, 0) AS attended,
    COALESCE(k.absences, 0) AS absences,
    COALESCE(k.unreadable, 0) AS unreadable,
    COALESCE(g.fill_ins, 0) AS fill_ins,
    COALESCE(g.missing, 0) AS missing,
    CASE WHEN (?7 IS NULL OR COALESCE(k.attended, 0) >= ?7) AND (?8 IS NULL OR (COALESCE(k.attended, 0) <= ?8 AND COALESCE(k.unreadable, 0) = 0)) THEN 1 ELSE 0 END AS is_hit
  FROM people p
  LEFT JOIN signups u ON ?5 IS NOT NULL AND u.raid_id = ?5 AND u.member_id = p.id
  LEFT JOIN marks k ON k.member_id = p.id
  LEFT JOIN signup_marks g ON g.member_id = p.id
  WHERE (?4 IS NULL OR p.role IN (SELECT value FROM json_each(?4)))
    AND (?6 IS NULL OR COALESCE(u.state, 'none') IN (SELECT value FROM json_each(?6)))
),
paged AS (
  SELECT row_number() OVER (ORDER BY lower(name), name, id) AS rn, *
  FROM (
    SELECT id, name, character, class, spec, role, character_id, attended, absences, unreadable, fill_ins, missing, signup
    FROM rows
    WHERE is_hit = 1
    ORDER BY lower(name), name, id
    LIMIT ?11 OFFSET ?10
  )
),
member_summary AS (
  SELECT
    COALESCE(SUM(is_hit), 0) AS total,
    COALESCE(SUM(CASE WHEN is_hit = 1 AND missing > 0 THEN 1 ELSE 0 END), 0) AS unmarked_members,
    COALESCE(SUM(CASE WHEN is_hit = 1 AND unreadable > 0 THEN 1 ELSE 0 END), 0) AS unreadable_members,
    COALESCE(SUM(CASE WHEN ?8 IS NOT NULL AND unreadable > 0 AND attended <= ?8 AND (?7 IS NULL OR attended >= ?7) THEN 1 ELSE 0 END), 0) AS held_back
  FROM rows
),
scope_summary AS (
  SELECT
    COUNT(*) AS raids,
    COALESCE(SUM(has_record), 0) AS with_record,
    COALESCE(SUM(julianday(ends_at) > julianday(?1)), 0) AS running
  FROM scope
),
summary AS (
  SELECT json_object(
    'total', m.total,
    'unmarked_members', m.unmarked_members,
    'unreadable_members', m.unreadable_members,
    'held_back', m.held_back,
    'no_role', (SELECT COUNT(*) FROM people WHERE ?4 IS NOT NULL AND role IS NULL),
    'raids', sc.raids,
    'with_record', sc.with_record,
    'running', sc.running,
    'without_record', json(COALESCE((
      SELECT json_group_array(json_object('starts_at', starts_at, 'title', title, 'instance', instance))
      FROM (SELECT id, starts_at, title, instance FROM scope WHERE has_record = 0 ORDER BY julianday(starts_at) DESC, id DESC LIMIT ${SHOWN_RAIDS})
    ), '[]'))
  ) AS s
  FROM member_summary m CROSS JOIN scope_summary sc
)
SELECT
  CASE WHEN p.rn IS NULL OR p.rn = 1 THEN summary.s END AS s,
  p.name, p.character, p.class, p.spec, p.role, p.character_id,
  p.attended, p.absences, p.unreadable, p.fill_ins, p.missing, p.signup
FROM summary
LEFT JOIN paged p ON 1 = 1
ORDER BY p.rn`;

const LATEST_STARTED_RAID_SQL = "SELECT id FROM raids WHERE status <> 'cancelled' AND held_until IS NULL AND starts_at <= ? ORDER BY starts_at DESC, id DESC LIMIT 1";

const PREVIOUS_SIGNUP_SQL = "SELECT character_id AS characterId, state, event_place AS eventPlace FROM signups WHERE raid_id = ? AND member_id = ?";

const ATTENDANCE_COUNTS_SQL = `SELECT
          (SELECT COUNT(*) FROM attendance WHERE raid_id = ?1) AS recorded,
          (SELECT COUNT(*) FROM signups s JOIN members m ON m.id = s.member_id AND m.left_at IS NULL WHERE s.raid_id = ?1 AND s.state IN ('in', 'late')) AS confirmed,
          (SELECT COUNT(*) FROM raid_wcl_reports WHERE raid_id = ?1) AS logged`;

const UNRECORDED_SIGNUPS_SQL = `SELECT m.display_name AS displayName, s.state AS signup, s.character_id AS characterId, c.first_name || ' ' || c.last_name AS characterName, c.class, c.spec, c.role
          FROM signups s JOIN members m ON m.id = s.member_id AND m.left_at IS NULL LEFT JOIN characters c ON c.id = s.character_id AND c.member_id = s.member_id
          WHERE s.raid_id = ? AND s.state IN ('in', 'late') AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.raid_id = s.raid_id AND a.member_id = s.member_id)
          ORDER BY m.display_name, s.member_id`;

const BOSS_NAME_SQL = "SELECT boss FROM raid_bosses WHERE raid_id = ? AND lower(boss) = lower(?)";

const ASSIGNMENT_SQL = `SELECT a.role_text, a.read_at FROM assignments AS a WHERE a.raid_id = ? AND a.boss = ? AND a.member_id = ? AND ${eligibleAssignmentSql("a")}`;

const OVERVIEW_ASSIGNMENTS_SQL = `SELECT a.boss, a.role_text, a.read_at FROM assignments AS a WHERE a.raid_id = ? AND a.member_id = ? AND ${eligibleAssignmentSql("a", { requireDutyText: true })} ORDER BY a.boss`;

const PREP_BOSS_THREADS_SQL = "SELECT boss FROM prep_boss_threads WHERE raid_id = ? ORDER BY boss";

const RAID_ID_BY_EVENT_SQL = "SELECT id FROM raids WHERE event_id = ?";

const CANCEL_NOTICE_JOB_SQL = "SELECT 1 AS present FROM jobs WHERE id = ? OR job_key = ? LIMIT 1";

export class RaidViewStore extends Context.Service<RaidViewStore, {
  readonly readLatestStartedRaidId: (now: string) => Effect.Effect<number | null, D1Failed>;
  readonly readPreviousSignup: (raidId: number, memberId: string) => Effect.Effect<PreviousSignup | null, D1Failed>;
  readonly readAttendanceHistory: (input: AttendanceHistoryInput) => Effect.Effect<readonly HistoryPageRow[], D1Failed>;
  readonly isRaidLead: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readAttendanceDetail: (raidId: number) => Effect.Effect<AttendanceDetail, D1Failed>;
  readonly readBossName: (raidId: number, boss: string) => Effect.Effect<string | null, D1Failed>;
  readonly readConfirmedMembers: (raidId: number, memberIds: readonly string[]) => Effect.Effect<ReadonlySet<string>, D1Failed>;
  readonly hasOverlappingPlannedRaid: (startsAt: string, raidId: number, viewer: string) => Effect.Effect<boolean, D1Failed>;
  readonly readAssignment: (raidId: number, boss: string, memberId: string) => Effect.Effect<AssignmentRow | null, D1Failed>;
  readonly readPrepOverview: (raidId: number, memberId: string) => Effect.Effect<PrepOverview, D1Failed>;
  readonly readRaidIdByEventId: (eventId: string) => Effect.Effect<number | null, D1Failed>;
  readonly hasCancelNoticeJob: (jobId: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/RaidViewStore") {
  static layer(db: D1Database): Layer.Layer<RaidViewStore> {
    return Layer.succeed(RaidViewStore, RaidViewStore.of({
      readLatestStartedRaidId: now => tryD1("raid-view.readLatestStartedRaidId", async () => (
        (await db.prepare(LATEST_STARTED_RAID_SQL).bind(now).first<{ readonly id: number }>())?.id ?? null
      )),
      readPreviousSignup: (raidId, memberId) => tryD1("raid-view.readPreviousSignup", () => (
        db.prepare(PREVIOUS_SIGNUP_SQL).bind(raidId, memberId).first<PreviousSignup>()
      )),
      readAttendanceHistory: input => tryD1("raid-view.readAttendanceHistory", async () => (
        await db.prepare(HISTORY_SQL).bind(
          input.now,
          input.from,
          input.to,
          input.rolesJson,
          input.forRaidId,
          input.signupJson,
          input.minAttended,
          input.maxAttended,
          input.raidingRanksJson,
          input.offset,
          input.limit,
        ).all<HistoryPageRow>()
      ).results),
      isRaidLead: memberId => tryD1("raid-view.isRaidLead", async () => (
        await db.prepare(`SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND ${raidLeadSql()}`).bind(memberId).first() !== null
      )),
      readAttendanceDetail: raidId => tryD1("raid-view.readAttendanceDetail", async () => {
        const [counts, unrecorded] = await Promise.all([
          db.prepare(ATTENDANCE_COUNTS_SQL).bind(raidId).first<AttendanceCounts>(),
          db.prepare(UNRECORDED_SIGNUPS_SQL).bind(raidId).all<UnrecordedSignup>(),
        ]);

        return { counts, unrecorded: unrecorded.results };
      }),
      readBossName: (raidId, boss) => tryD1("raid-view.readBossName", async () => (
        (await db.prepare(BOSS_NAME_SQL).bind(raidId, boss).first<{ readonly boss: string }>())?.boss ?? null
      )),
      readConfirmedMembers: (raidId, memberIds) => tryD1("raid-view.readConfirmedMembers", async () => {
        const marks = memberIds.map(() => "?").join(",");
        const confirmed = await db.prepare(`SELECT member_id FROM signups JOIN members m ON m.id = signups.member_id WHERE m.left_at IS NULL AND raid_id = ? AND state IN ('in', 'late') AND member_id IN (${marks})`).bind(raidId, ...memberIds).all<{ readonly member_id: string }>();

        return new Set(confirmed.results.map(row => row.member_id));
      }),
      hasOverlappingPlannedRaid: (startsAt, raidId, viewer) => tryD1("raid-view.hasOverlappingPlannedRaid", async () => (
        await db.prepare(`SELECT 1 FROM raids WHERE starts_at = ? AND id <> ? AND status = 'planned' AND ${heldRaidVisible()} LIMIT 1`).bind(startsAt, raidId, viewer).first() !== null
      )),
      readAssignment: (raidId, boss, memberId) => tryD1("raid-view.readAssignment", () => (
        db.prepare(ASSIGNMENT_SQL).bind(raidId, boss, memberId).first<AssignmentRow>()
      )),
      readPrepOverview: (raidId, memberId) => tryD1("raid-view.readPrepOverview", async () => {
        const [mine, bosses] = await Promise.all([
          db.prepare(OVERVIEW_ASSIGNMENTS_SQL).bind(raidId, memberId).all<OverviewAssignmentRow>(),
          db.prepare(PREP_BOSS_THREADS_SQL).bind(raidId).all<{ readonly boss: string }>(),
        ]);

        return { assignments: mine.results, bosses: bosses.results.map(row => row.boss) };
      }),
      readRaidIdByEventId: eventId => tryD1("raid-view.readRaidIdByEventId", async () => (
        (await db.prepare(RAID_ID_BY_EVENT_SQL).bind(eventId).first<{ readonly id: number }>())?.id ?? null
      )),
      hasCancelNoticeJob: jobId => tryD1("raid-view.hasCancelNoticeJob", async () => (
        await db.prepare(CANCEL_NOTICE_JOB_SQL).bind(jobId, jobId).first<{ readonly present: number }>() !== null
      )),
    }));
  }
}
