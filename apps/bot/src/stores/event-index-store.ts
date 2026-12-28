import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const EVENT_ID_PATTERN = /^[a-f0-9]{16}$/u;

const ISO_DATETIME_UTC_PATTERN = /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z)$/u;

const instant = Schema.String.check(Schema.isPattern(ISO_DATETIME_UTC_PATTERN));

const eventIndexPageRowSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(EVENT_ID_PATTERN)),
  starts_at: instant,
  ends_at: Schema.NullOr(instant),
});

const decodeEventIndexPageRows = Schema.decodeUnknownSync(Schema.Array(eventIndexPageRowSchema));

export type EventIndexPageRow = typeof eventIndexPageRowSchema.Type;

export interface UpsertEventIndexInput {
  readonly id: string;
  readonly channelId: string;
  readonly startsAt: string;
  readonly status: string;
  readonly createdAt: string;
  readonly endsAt: string;
  readonly publishAt: string | null;
  readonly version: number;
  readonly workDueAt: number;
}

export const EVENT_INDEX_PERIODS = ["upcoming", "past", "drafts", "scheduled"] as const;

export type EventIndexPeriod = (typeof EVENT_INDEX_PERIODS)[number];

export interface ScanEventIndexQuery {
  readonly period: EventIndexPeriod;
  readonly channelIdsJson: string;
  readonly at: string;
  readonly after: { readonly start: string; readonly id: string } | null;
  readonly since?: string;
  readonly until?: string;
  readonly pageSize: number;
}

export interface MemberDisplayNameRow {
  readonly id: string;
  readonly display_name: string;
}

export interface SignupPresetRow {
  readonly id: string;
  readonly name: string;
  readonly options_json: string;
}

export interface SignupPresetSummaryRow {
  readonly name: string;
  readonly options_json: string;
}

const UPSERT_INDEX_SQL = "INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version, work_due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET channel_id = excluded.channel_id, starts_at = excluded.starts_at, status = excluded.status, ends_at = excluded.ends_at, publish_at = excluded.publish_at, indexed_version = excluded.indexed_version, work_due_at = COALESCE(event_index.work_due_at, excluded.work_due_at) WHERE event_index.indexed_version IS NULL OR event_index.indexed_version <= excluded.indexed_version";

const UPDATE_WORK_DUE_SQL = "UPDATE event_index SET work_due_at = CASE WHEN work_due_at IS NULL OR work_due_at > ? THEN ? ELSE work_due_at END WHERE id = ?";

const INSERT_INDEX_IGNORE_SQL = "INSERT OR IGNORE INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version, work_due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";

const SET_WORK_DUE_SQL = "UPDATE event_index SET work_due_at = ? WHERE id = ?";

const DELETE_INDEX_IF_NO_COPIES_SQL = "DELETE FROM event_index WHERE id = ? AND NOT EXISTS (SELECT 1 FROM event_calendar_sync WHERE event_id = ?)";

const LIST_DUE_IDS_SQL = "SELECT id FROM event_index WHERE work_due_at <= ? ORDER BY work_due_at, id LIMIT 500";

const BACKFILL_INDEX_ENDS_SQL = "UPDATE event_index SET ends_at = ?, publish_at = ?, indexed_version = ? WHERE id = ? AND ends_at IS NULL AND (indexed_version IS NULL OR indexed_version <= ?)";

const LIST_MEMBER_DISPLAY_NAMES_SQL = "SELECT id, display_name FROM members WHERE id IN (SELECT value FROM json_each(?))";

const LIST_SIGNUP_PRESETS_SQL = "SELECT id, name, options_json FROM event_signup_presets ORDER BY name, id LIMIT 100";

const READ_SIGNUP_PRESET_SQL = "SELECT name, options_json FROM event_signup_presets WHERE id = ?";

const COUNT_SIGNUP_PRESETS_SQL = "SELECT count(*) AS n FROM event_signup_presets";

const INSERT_SIGNUP_PRESET_IGNORE_SQL = "INSERT OR IGNORE INTO event_signup_presets (id, name, options_json, creator_id, created_at) VALUES (?, ?, ?, ?, ?)";

const DELETE_SIGNUP_PRESET_SQL = "DELETE FROM event_signup_presets WHERE id = ?";

function buildScanQuery(query: ScanEventIndexQuery) {
  const comparison = query.period === "past" ? "<" : ">";
  const direction = query.period === "past" ? "DESC" : "ASC";

  const predicate = Match.value(query.period).pipe(
    Match.when("drafts", () => "status = 'draft'"),
    Match.when("scheduled", () => "status = 'published' AND (ends_at IS NULL OR (publish_at IS NOT NULL AND julianday(ends_at) > julianday(?2)))"),
    Match.orElse(() => `status != 'draft' AND (ends_at IS NULL OR julianday(ends_at) ${query.period === "past" ? "<=" : ">"} julianday(?2))`),
  );

  const values: string[] = [query.channelIdsJson, query.at];
  const bind = (value: string): string => `?${values.push(value)}`;
  let key = "";

  if (query.after !== null) {
    const start = bind(query.after.start);

    key = `AND (julianday(starts_at) ${comparison} julianday(${start}) OR (julianday(starts_at) = julianday(${start}) AND id ${comparison} ${bind(query.after.id)}))`;
  }

  if (query.since !== undefined) key += ` AND julianday(starts_at) >= julianday(${bind(query.since)})`;

  if (query.until !== undefined) key += ` AND julianday(starts_at) <= julianday(${bind(query.until)})`;

  const sql = `SELECT id, starts_at, ends_at FROM event_index WHERE channel_id IN (SELECT value FROM json_each(?1)) AND julianday(?2) IS NOT NULL AND (${predicate}) ${key} ORDER BY julianday(starts_at) ${direction}, id ${direction} LIMIT ${query.pageSize + 1}`;

  return { sql, values };
}

export class EventIndexStore extends Context.Service<EventIndexStore, {
  readonly upsertIndex: (input: UpsertEventIndexInput) => Effect.Effect<void, D1Failed>;
  readonly updateWorkDue: (at: number, id: string) => Effect.Effect<boolean, D1Failed>;
  readonly insertIndexIgnore: (input: UpsertEventIndexInput) => Effect.Effect<void, D1Failed>;
  readonly setWorkDue: (at: number | null, id: string) => Effect.Effect<void, D1Failed>;
  readonly deleteIndexIfNoCalendarCopies: (id: string) => Effect.Effect<void, D1Failed>;
  readonly listDueIds: (nowMs: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly scanPage: (query: ScanEventIndexQuery) => Effect.Effect<readonly EventIndexPageRow[], D1Failed>;
  readonly backfillIndexEnds: (endsAt: string, publishAt: string | null, version: number, id: string) => Effect.Effect<void, D1Failed>;
  readonly listMemberDisplayNames: (idsJson: string) => Effect.Effect<readonly MemberDisplayNameRow[], D1Failed>;
  readonly listSignupPresets: () => Effect.Effect<readonly SignupPresetRow[], D1Failed>;
  readonly readSignupPreset: (id: string) => Effect.Effect<SignupPresetSummaryRow | null, D1Failed>;
  readonly countSignupPresets: () => Effect.Effect<number, D1Failed>;
  readonly insertSignupPresetIgnore: (id: string, name: string, optionsJson: string, creatorId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly deleteSignupPreset: (id: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/EventIndexStore") {
  static layer(db: D1Database): Layer.Layer<EventIndexStore> {
    return Layer.succeed(EventIndexStore, EventIndexStore.of({
      upsertIndex: input => Effect.asVoid(tryD1("event-index.upsertIndex", () =>
        db.prepare(UPSERT_INDEX_SQL).bind(
          input.id, input.channelId, input.startsAt, input.status, input.createdAt,
          input.endsAt, input.publishAt, input.version, input.workDueAt,
        ).run())),

      updateWorkDue: (at, id) => tryD1("event-index.updateWorkDue", async () =>
        (await db.prepare(UPDATE_WORK_DUE_SQL).bind(at, at, id).run()).meta.changes !== 0),

      insertIndexIgnore: input => Effect.asVoid(tryD1("event-index.insertIndexIgnore", () =>
        db.prepare(INSERT_INDEX_IGNORE_SQL).bind(
          input.id, input.channelId, input.startsAt, input.status, input.createdAt,
          input.endsAt, input.publishAt, input.version, input.workDueAt,
        ).run())),

      setWorkDue: (at, id) => Effect.asVoid(tryD1("event-index.setWorkDue", () =>
        db.prepare(SET_WORK_DUE_SQL).bind(at, id).run())),

      deleteIndexIfNoCalendarCopies: id => Effect.asVoid(tryD1("event-index.deleteIndexIfNoCalendarCopies", () =>
        db.prepare(DELETE_INDEX_IF_NO_COPIES_SQL).bind(id, id).run())),

      listDueIds: nowMs => tryD1("event-index.listDueIds", async () =>
        (await db.prepare(LIST_DUE_IDS_SQL).bind(nowMs).all<{ readonly id: string }>()).results.map(row => row.id)),

      scanPage: query => Effect.flatMap(
        tryD1("event-index.scanPage", async () => {
          const { sql, values } = buildScanQuery(query);

          return (await db.prepare(sql).bind(...values).all()).results;
        }),
        results => tryD1("events-page.decodeIndexRows", async () => decodeEventIndexPageRows(results)),
      ),

      backfillIndexEnds: (endsAt, publishAt, version, id) => Effect.asVoid(tryD1("event-index.backfillIndexEnds", () =>
        db.prepare(BACKFILL_INDEX_ENDS_SQL).bind(endsAt, publishAt, version, id, version).run())),

      listMemberDisplayNames: idsJson => tryD1("event-index.listMemberDisplayNames", async () =>
        (await db.prepare(LIST_MEMBER_DISPLAY_NAMES_SQL).bind(idsJson).all<MemberDisplayNameRow>()).results),

      listSignupPresets: () => tryD1("event-index.listSignupPresets", async () =>
        (await db.prepare(LIST_SIGNUP_PRESETS_SQL).all<SignupPresetRow>()).results),

      readSignupPreset: id => tryD1("event-index.readSignupPreset", () =>
        db.prepare(READ_SIGNUP_PRESET_SQL).bind(id).first<SignupPresetSummaryRow>()),

      countSignupPresets: () => tryD1("event-index.countSignupPresets", async () =>
        (await db.prepare(COUNT_SIGNUP_PRESETS_SQL).first<{ readonly n: number }>())?.n ?? 0),

      insertSignupPresetIgnore: (id, name, optionsJson, creatorId, now) => Effect.asVoid(tryD1("event-index.insertSignupPresetIgnore", () =>
        db.prepare(INSERT_SIGNUP_PRESET_IGNORE_SQL).bind(id, name, optionsJson, creatorId, now).run())),

      deleteSignupPreset: id => Effect.asVoid(tryD1("event-index.deleteSignupPreset", () =>
        db.prepare(DELETE_SIGNUP_PRESET_SQL).bind(id).run())),
    }));
  }
}
