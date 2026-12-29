import { Snowflake } from "@tiger/core/discord-id";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const snowflake = Snowflake;

const stateRowSchema = Schema.Struct({
  revision: Schema.Int,
  published_revision: Schema.Int,
  forum_id: Schema.NullOr(snowflake),
  thread_id: Schema.NullOr(snowflake),
  create_started: Schema.Int,
  published_hash: Schema.NullOr(Schema.String),
  retry_after: Schema.NullOr(Schema.String),
});

const pageRowSchema = Schema.Struct({
  page: Schema.Int,
  message_id: Schema.NullOr(snowflake),
});

const surveyRowSchema = Schema.Struct({
  member_id: Schema.String,
  display_name: Schema.String,
  rank: Schema.String,
  character_id: Schema.NullOr(Schema.Finite),
  first_name: Schema.NullOr(Schema.String),
  last_name: Schema.NullOr(Schema.String),
  is_main: Schema.NullOr(Schema.Literals([0, 1])),
  status: Schema.NullOr(Schema.Literals(["confirmed", "tentative"])),
  flexible: Schema.NullOr(Schema.Literals([0, 1])),
  slot: Schema.NullOr(Schema.Literals(["primary", "secondary"])),
  profession: Schema.NullOr(Schema.String),
});

const decodeStateRow = Schema.decodeUnknownSync(stateRowSchema);

const decodePageRow = Schema.decodeUnknownSync(pageRowSchema);

const decodeSurveyRow = Schema.decodeUnknownSync(surveyRowSchema);

export type ProfessionForumStateRow = typeof stateRowSchema.Type;

export type ProfessionForumPageRow = typeof pageRowSchema.Type;

export type ProfessionSurveyRow = typeof surveyRowSchema.Type;

const READ_SURVEY_ROWS_SQL = `
    SELECT m.id AS member_id, m.display_name, m.rank, c.id AS character_id,
      c.first_name, c.last_name, c.is_main, p.status, p.flexible, e.slot, e.profession
    FROM members m
    LEFT JOIN characters c ON c.member_id = m.id AND c.archived_at IS NULL
    LEFT JOIN profession_plans p ON p.character_id = c.id
    LEFT JOIN profession_plan_entries e ON e.character_id = p.character_id
    WHERE m.left_at IS NULL
    ORDER BY m.display_name, m.id, c.is_main DESC, c.first_name, c.last_name, c.id, e.slot, e.profession
  `;

export class ProfessionForumStore extends Context.Service<ProfessionForumStore, {
  readonly readConfigRaw: () => Effect.Effect<string | null, D1Failed>;
  readonly readState: () => Effect.Effect<ProfessionForumStateRow, D1Failed>;
  readonly markRevisionDirtyIfPublished: () => Effect.Effect<void, D1Failed>;
  readonly setRetryAfter: (retryAfter: string) => Effect.Effect<void, D1Failed>;
  readonly markThreadCreateStarted: (forumId: string) => Effect.Effect<void, D1Failed>;
  readonly clearThreadCreateStarted: () => Effect.Effect<void, D1Failed>;
  readonly setThread: (forumId: string, threadId: string) => Effect.Effect<void, D1Failed>;
  readonly readPageMessage: (page: number) => Effect.Effect<string | null, D1Failed>;
  readonly upsertPage: (page: number, messageId: string) => Effect.Effect<void, D1Failed>;
  readonly listPages: () => Effect.Effect<readonly ProfessionForumPageRow[], D1Failed>;
  readonly markPublished: (revision: number, refreshedAt: string, hash: string) => Effect.Effect<void, D1Failed>;
  readonly listSurveyRows: () => Effect.Effect<readonly ProfessionSurveyRow[], D1Failed>;
}>()("tiger/bot/ProfessionForumStore") {
  static layer(db: D1Database): Layer.Layer<ProfessionForumStore> {
    return Layer.succeed(ProfessionForumStore, ProfessionForumStore.of({
      readConfigRaw: () => tryD1("profession-forum.readConfigRaw", async () =>
        (await db.prepare("SELECT value FROM settings WHERE key = 'profession_forum'").first<{ readonly value: string }>())?.value ?? null),

      readState: () => tryD1("profession-forum.readState", async () => {
        const row = await db.prepare("SELECT revision, published_revision, forum_id, thread_id, create_started, published_hash, retry_after FROM profession_forum WHERE id = 1").first();

        return decodeStateRow(row);
      }),

      markRevisionDirtyIfPublished: () => tryD1("profession-forum.markRevisionDirtyIfPublished", async () => {
        await db.prepare("UPDATE profession_forum SET revision = revision + 1 WHERE id = 1 AND revision = published_revision").run();
      }),

      setRetryAfter: retryAfter => tryD1("profession-forum.setRetryAfter", async () => {
        await db.prepare("UPDATE profession_forum SET retry_after = ? WHERE id = 1").bind(retryAfter).run();
      }),

      markThreadCreateStarted: forumId => tryD1("profession-forum.markThreadCreateStarted", async () => {
        await db.prepare("UPDATE profession_forum SET forum_id = ?, create_started = 1 WHERE id = 1").bind(forumId).run();
      }),

      clearThreadCreateStarted: () => tryD1("profession-forum.clearThreadCreateStarted", async () => {
        await db.prepare("UPDATE profession_forum SET forum_id = NULL, create_started = 0 WHERE id = 1 AND thread_id IS NULL").run();
      }),

      setThread: (forumId, threadId) => tryD1("profession-forum.setThread", async () => {
        await db.prepare("UPDATE profession_forum SET forum_id = ?, thread_id = ? WHERE id = 1").bind(forumId, threadId).run();
      }),

      readPageMessage: page => tryD1("profession-forum.readPageMessage", async () =>
        (await db.prepare("SELECT message_id FROM profession_forum_pages WHERE page = ?").bind(page).first<{ readonly message_id: string | null }>())?.message_id ?? null),

      upsertPage: (page, messageId) => tryD1("profession-forum.upsertPage", async () => {
        await db.prepare("INSERT OR REPLACE INTO profession_forum_pages (page, message_id) VALUES (?, ?)").bind(page, messageId).run();
      }),

      listPages: () => tryD1("profession-forum.listPages", async () => {
        const rows = await db.prepare("SELECT page, message_id FROM profession_forum_pages ORDER BY page").all();

        return rows.results.map(item => decodePageRow(item));
      }),

      markPublished: (revision, refreshedAt, hash) => tryD1("profession-forum.markPublished", async () => {
        await db.prepare("UPDATE profession_forum SET published_revision = ?, refreshed_at = ?, published_hash = ?, retry_after = NULL WHERE id = 1")
          .bind(revision, refreshedAt, hash).run();
      }),

      listSurveyRows: () => tryD1("profession-forum.listSurveyRows", async () => {
        const rows = await db.prepare(READ_SURVEY_ROWS_SQL).all();

        return rows.results.map(item => decodeSurveyRow(item));
      }),
    }));
  }
}
