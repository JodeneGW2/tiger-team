import { Snowflake } from "@tiger/core/discord-id";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { D1Failed, tryD1 } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";

const snowflake = Snowflake;

const threadRowSchema = Schema.Struct({
  forum_id: Schema.NullOr(snowflake),
  thread_id: Schema.NullOr(snowflake),
  create_started: Schema.Finite,
});

const pageRowSchema = Schema.Struct({
  page: Schema.Int,
  message_id: Schema.NullOr(snowflake),
  content_hash: Schema.NullOr(Schema.String),
});

const decodeThreadRow = Schema.decodeUnknownSync(threadRowSchema);

const decodePageRow = Schema.decodeUnknownSync(pageRowSchema);

export type SurveyForumThreadRow = typeof threadRowSchema.Type;

export type SurveyForumPageRow = typeof pageRowSchema.Type;

export interface BountyBoardWaitingRow {
  readonly need_key: string;
  readonly label: string;
  readonly name: string;
}

export interface BountyBoardOpenRunRow {
  readonly id: string;
  readonly label: string;
}

export interface BountyBoardRunPersonRow {
  readonly run_id: string;
  readonly role: "recruit" | "tank" | "healer";
  readonly name: string;
}

export interface SurveyForumThreadStartedRow {
  readonly thread_id: string | null;
  readonly create_started: number;
}

export const surveyForumPostOnceFence = (key: string, token: string): PostOnceFence => ({
  existsSql: "SELECT 1 FROM survey_forum_threads WHERE key = ? AND claim_token = ?",
  bindings: [key, token],
  errorMessage: "The survey forum lease was lost",
});

export class SurveyForumStoreError extends Data.TaggedError("SurveyForumStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const BOUNTY_WAITING_SQL = `
    SELECT n.need_key, n.label, COALESCE(p.character, m.display_name) AS name
    FROM bounty_needs n
    JOIN members m ON m.id = n.member_id AND m.left_at IS NULL
    LEFT JOIN bounty_profiles p ON p.member_id = n.member_id
    WHERE NOT EXISTS (SELECT 1 FROM bounty_run_members r WHERE r.member_id = n.member_id AND r.need_key = n.need_key AND r.role = 'recruit' AND r.ended_at IS NULL)
    ORDER BY n.updated_at, n.member_id`;

const BOUNTY_RUN_PEOPLE_SQL = `
    SELECT r.run_id, r.role, COALESCE(p.character, m.display_name) AS name
    FROM bounty_run_members r
    JOIN bounty_runs u ON u.id = r.run_id AND u.state = 'open'
    JOIN members m ON m.id = r.member_id AND m.left_at IS NULL
    LEFT JOIN bounty_profiles p ON p.member_id = r.member_id
    WHERE r.ended_at IS NULL ORDER BY r.joined_at, r.id`;

export class SurveyForumStore extends Context.Service<SurveyForumStore, {
  readonly setThreadFound: (key: string, forumId: string, threadId: string) => Effect.Effect<void, D1Failed>;
  readonly markThreadCreateStarted: (key: string, forumId: string) => Effect.Effect<void, D1Failed>;
  readonly clearThreadCreateStarted: (key: string) => Effect.Effect<void, D1Failed>;
  readonly setThreadId: (key: string, threadId: string) => Effect.Effect<void, D1Failed>;
  readonly readPageMessage: (key: string, page: number) => Effect.Effect<string | null, D1Failed>;
  readonly upsertPage: (key: string, page: number, messageId: string, contentHash: string | null) => Effect.Effect<void, D1Failed>;
  readonly readThread: (key: string) => Effect.Effect<SurveyForumThreadRow | null, D1Failed>;
  readonly resetDeletedThread: (key: string, threadId: string, token: string) => Effect.Effect<boolean, D1Failed>;
  readonly listPages: (key: string) => Effect.Effect<readonly SurveyForumPageRow[], D1Failed>;
  readonly ensureThread: (key: string) => Effect.Effect<void, D1Failed>;
  readonly claimThread: (key: string, token: string, until: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly renewClaim: (key: string, token: string, until: string) => Effect.Effect<boolean, D1Failed>;
  readonly releaseClaim: (key: string, token: string) => Effect.Effect<void, D1Failed>;
  readonly listBountyWaiting: () => Effect.Effect<readonly BountyBoardWaitingRow[], D1Failed>;
  readonly listBountyOpenRuns: () => Effect.Effect<readonly BountyBoardOpenRunRow[], D1Failed>;
  readonly listBountyRunPeople: () => Effect.Effect<readonly BountyBoardRunPersonRow[], D1Failed>;
  readonly readThreadStarted: (key: string) => Effect.Effect<SurveyForumThreadStartedRow | null, D1Failed>;
}>()("tiger/bot/SurveyForumStore") {
  static layer(db: D1Database): Layer.Layer<SurveyForumStore> {
    return Layer.succeed(SurveyForumStore, SurveyForumStore.of({
      setThreadFound: (key, forumId, threadId) => tryD1("survey-forum.setThreadFound", async () => {
        await db.prepare("UPDATE survey_forum_threads SET forum_id = ?, thread_id = ? WHERE key = ?").bind(forumId, threadId, key).run();
      }),

      markThreadCreateStarted: (key, forumId) => tryD1("survey-forum.markThreadCreateStarted", async () => {
        await db.prepare("UPDATE survey_forum_threads SET forum_id = ?, create_started = 1 WHERE key = ?").bind(forumId, key).run();
      }),

      clearThreadCreateStarted: key => tryD1("survey-forum.clearThreadCreateStarted", async () => {
        await db.prepare("UPDATE survey_forum_threads SET create_started = 0 WHERE key = ? AND thread_id IS NULL").bind(key).run();
      }),

      setThreadId: (key, threadId) => tryD1("survey-forum.setThreadId", async () => {
        await db.prepare("UPDATE survey_forum_threads SET thread_id = ? WHERE key = ?").bind(threadId, key).run();
      }),

      readPageMessage: (key, page) => tryD1("survey-forum.readPageMessage", async () =>
        (await db.prepare("SELECT message_id FROM survey_forum_pages WHERE key = ? AND page = ?").bind(key, page).first<{ readonly message_id: string | null }>())?.message_id ?? null),

      upsertPage: (key, page, messageId, contentHash) => tryD1("survey-forum.upsertPage", async () => {
        await db.prepare("INSERT INTO survey_forum_pages (key, page, message_id, content_hash) VALUES (?, ?, ?, ?) ON CONFLICT (key, page) DO UPDATE SET message_id = excluded.message_id, content_hash = excluded.content_hash").bind(key, page, messageId, contentHash).run();
      }),

      readThread: key => tryD1("survey-forum.readThread", async () => {
        const row = await db.prepare("SELECT forum_id, thread_id, create_started FROM survey_forum_threads WHERE key = ?").bind(key).first();

        return row === null ? null : decodeThreadRow(row);
      }),

      resetDeletedThread: (key, threadId, token) => {
        if (db.batch === undefined) {
          return Effect.fail(new D1Failed({
            operation: "survey-forum.resetDeletedThread",
            cause: new SurveyForumStoreError({
              operation: "survey-forum.resetDeletedThread",
              reason: "Board recovery requires a D1 batch",
            }),
          }));
        }

        const batch = db.batch.bind(db);

        return tryD1("survey-forum.resetDeletedThread", async () => {
          const reset = await batch([
            db.prepare("UPDATE survey_forum_threads SET thread_id = NULL, create_started = 0 WHERE key = ? AND thread_id = ? AND claim_token = ?").bind(key, threadId, token),
            db.prepare("DELETE FROM survey_forum_pages WHERE key = ? AND changes() = 1").bind(key),
          ]);

          return reset[0]?.meta.changes === 1;
        });
      },

      listPages: key => tryD1("survey-forum.listPages", async () => {
        const rows = await db.prepare("SELECT page, message_id, content_hash FROM survey_forum_pages WHERE key = ? ORDER BY page").bind(key).all();

        return rows.results.map(item => decodePageRow(item));
      }),

      ensureThread: key => tryD1("survey-forum.ensureThread", async () => {
        await db.prepare("INSERT OR IGNORE INTO survey_forum_threads (key) VALUES (?)").bind(key).run();
      }),

      claimThread: (key, token, until, now) => tryD1("survey-forum.claimThread", async () =>
        (await db.prepare("UPDATE survey_forum_threads SET claim_token = ?, claim_until = ? WHERE key = ? AND (claim_until IS NULL OR claim_until <= ?)").bind(token, until, key, now).run()).meta.changes === 1),

      renewClaim: (key, token, until) => tryD1("survey-forum.renewClaim", async () =>
        (await db.prepare("UPDATE survey_forum_threads SET claim_until = ? WHERE key = ? AND claim_token = ?").bind(until, key, token).run()).meta.changes === 1),

      releaseClaim: (key, token) => tryD1("survey-forum.releaseClaim", async () => {
        await db.prepare("UPDATE survey_forum_threads SET claim_token = NULL, claim_until = NULL WHERE key = ? AND claim_token = ?").bind(key, token).run();
      }),

      listBountyWaiting: () => tryD1("survey-forum.listBountyWaiting", async () =>
        (await db.prepare(BOUNTY_WAITING_SQL).all<BountyBoardWaitingRow>()).results),

      listBountyOpenRuns: () => tryD1("survey-forum.listBountyOpenRuns", async () =>
        (await db.prepare("SELECT id, label FROM bounty_runs WHERE state = 'open' ORDER BY created_at, id").all<BountyBoardOpenRunRow>()).results),

      listBountyRunPeople: () => tryD1("survey-forum.listBountyRunPeople", async () =>
        (await db.prepare(BOUNTY_RUN_PEOPLE_SQL).all<BountyBoardRunPersonRow>()).results),

      readThreadStarted: key => tryD1("survey-forum.readThreadStarted", () =>
        db.prepare("SELECT thread_id, create_started FROM survey_forum_threads WHERE key = ?").bind(key).first<SurveyForumThreadStartedRow>()),
    }));
  }
}
