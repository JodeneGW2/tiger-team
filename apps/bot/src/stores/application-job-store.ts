import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import type { JobRecord } from "./jobs-store.ts";

export interface OpenQuestionRow {
  readonly id: number;
  readonly application_id: number;
  readonly pending_notice: string | null;
  readonly question: string;
  readonly message_id: string;
  readonly last_scanned_message_id: string | null;
  readonly thread_id: string;
  readonly discord_user_id: string;
}

export interface AnswerNoticeRow {
  readonly question: string;
  readonly answer: string | null;
  readonly thread_id: string | null;
  readonly review_thread_id: string | null;
  readonly status: string;
  readonly archived_at: string | null;
  readonly discord_username: string;
  readonly character: string | null;
}

export interface AcceptedMemberRoleRow {
  readonly rank: string;
  readonly founding: number;
  readonly duties: string;
  readonly left_at: string | null;
}

export interface ApplicationIdRow {
  readonly id: number;
}

export interface QuestionTimingRow {
  readonly asked_at: string;
  readonly answered_at: string | null;
}

export interface UnnamedThreadsRow {
  readonly id: number;
  readonly discord_username: string;
  readonly character: string | null;
  readonly thread_id: string | null;
  readonly review_thread_id: string | null;
}

export interface WaitingReminderRow {
  readonly id: number;
  readonly question_id: number;
  readonly asked_at: string;
}

export interface ReviewReminderRow {
  readonly id: number;
  readonly review_thread_id: string;
}

export interface InsertQuestionInput {
  readonly applicationId: number;
  readonly jobKey: string;
  readonly askedBy: string;
  readonly question: string;
  readonly askedAt: string;
}

export interface ListPendingAnswerNoticesInput {
  readonly now: string;
  readonly staleAfterMs: number;
  readonly maxAttempts: number;
  readonly windowCutoff: string;
}

export interface ApplicationJobService {
  readonly insertQuestion: (input: InsertQuestionInput) => Effect.Effect<void, D1Failed>;
  readonly setQuestionMessageId: (messageId: string | null, jobKey: string) => Effect.Effect<void, D1Failed>;
  readonly listOpenQuestions: (since: string) => Effect.Effect<readonly OpenQuestionRow[], D1Failed>;
  readonly markQuestionsChecked: (now: string, idsJson: string) => Effect.Effect<void, D1Failed>;
  readonly setQuestionScanCursor: (cursor: string, idsJson: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingAnswerNotices: (input: ListPendingAnswerNoticesInput) => Effect.Effect<readonly JobRecord[], D1Failed>;
  readonly listAnsweredQuestions: (applicationId: number, idsJson: string) => Effect.Effect<readonly AnswerNoticeRow[], D1Failed>;
  readonly readMemberRoleInfo: (memberId: string) => Effect.Effect<AcceptedMemberRoleRow | null, D1Failed>;
  readonly listPendingAcceptedSetup: () => Effect.Effect<readonly ApplicationIdRow[], D1Failed>;
  readonly promoteTrialToOfficer: (dutiesJson: string, memberId: string) => Effect.Effect<void, D1Failed>;
  readonly readJobResultRef: (jobKey: string) => Effect.Effect<string | null | undefined, D1Failed>;
  readonly readQuestionTiming: (questionId: number, applicationId: number) => Effect.Effect<QuestionTimingRow | null, D1Failed>;
  readonly listUnnamedThreads: () => Effect.Effect<readonly UnnamedThreadsRow[], D1Failed>;
  readonly listPendingThreadActions: () => Effect.Effect<readonly ApplicationIdRow[], D1Failed>;
  readonly listPendingThreadStaff: () => Effect.Effect<readonly ApplicationIdRow[], D1Failed>;
  readonly listPendingFiledApplicantThreads: () => Effect.Effect<readonly ApplicationIdRow[], D1Failed>;
  readonly listPendingThreadExtras: () => Effect.Effect<readonly ApplicationIdRow[], D1Failed>;
  readonly listPendingArchiveButtons: (cardLayout: string) => Effect.Effect<readonly ApplicationIdRow[], D1Failed>;
  readonly listWaitingReminders: (nudgeCutoff: string, staleCutoff: string) => Effect.Effect<readonly WaitingReminderRow[], D1Failed>;
  readonly listReviewReminders: (cutoff: string) => Effect.Effect<readonly ReviewReminderRow[], D1Failed>;
}

export class ApplicationJobStore extends Context.Service<ApplicationJobStore, ApplicationJobService>()("tiger/bot/ApplicationJobStore") {
  static layer(db: D1Database): Layer.Layer<ApplicationJobStore> {
    return Layer.succeed(ApplicationJobStore, ApplicationJobStore.of({
      insertQuestion: input => tryD1("application-job.insertQuestion", async () => {
        await db.prepare("INSERT OR IGNORE INTO application_questions (application_id, job_key, asked_by, question, asked_at) VALUES (?, ?, ?, ?, ?)")
          .bind(input.applicationId, input.jobKey, input.askedBy, input.question, input.askedAt).run();
      }),

      setQuestionMessageId: (messageId, jobKey) => tryD1("application-job.setQuestionMessageId", async () => {
        await db.prepare("UPDATE application_questions SET message_id = ? WHERE job_key = ? AND message_id IS NULL").bind(messageId, jobKey).run();
      }),

      listOpenQuestions: since => tryD1("application-job.listOpenQuestions", async () =>
        (await db.prepare(`
      WITH due AS (
        SELECT q.application_id FROM application_questions AS q JOIN applications AS a ON a.id = q.application_id
        WHERE q.answered_at IS NULL AND q.message_id IS NOT NULL AND a.thread_id IS NOT NULL AND q.asked_at >= ?1
        GROUP BY q.application_id
        ORDER BY MAX(q.last_checked_at), MIN(q.asked_at), q.application_id LIMIT 20
      )
      SELECT q.id, q.application_id, q.message_id, q.last_scanned_message_id, q.question, a.thread_id, a.discord_user_id,
             CASE WHEN a.review_thread_id IS NOT NULL AND a.archived_at IS NULL
                    AND a.status IN ('open', 'awaiting_join') AND (j.id IS NULL OR j.state NOT IN ('done', 'failed'))
                    AND EXISTS (SELECT 1 FROM jobs WHERE job_key = q.job_key || ':post' AND state = 'done')
                  THEN q.job_key || ':notify' END AS pending_notice
      FROM due JOIN application_questions AS q ON q.application_id = due.application_id
      JOIN applications AS a ON a.id = q.application_id
      LEFT JOIN jobs AS j ON j.job_key = q.job_key || ':notify'
      WHERE q.answered_at IS NULL AND q.message_id IS NOT NULL AND q.asked_at >= ?1
      ORDER BY LENGTH(q.message_id), q.message_id, q.id
    `).bind(since).all<OpenQuestionRow>()).results),

      markQuestionsChecked: (now, idsJson) => tryD1("application-job.markQuestionsChecked", async () => {
        await db.prepare("UPDATE application_questions SET last_checked_at = ? WHERE id IN (SELECT value FROM json_each(?))")
          .bind(now, idsJson).run();
      }),

      setQuestionScanCursor: (cursor, idsJson) => tryD1("application-job.setQuestionScanCursor", async () => {
        await db.prepare(`
          UPDATE application_questions
          SET last_scanned_message_id = ?1
          WHERE id IN (SELECT value FROM json_each(?2))
            AND (
              last_scanned_message_id IS NULL
              OR LENGTH(last_scanned_message_id) < LENGTH(?1)
              OR (LENGTH(last_scanned_message_id) = LENGTH(?1) AND last_scanned_message_id < ?1)
            )
        `).bind(cursor, idsJson).run();
      }),

      listPendingAnswerNotices: input => tryD1("application-job.listPendingAnswerNotices", async () =>
        (await db.prepare(`
    SELECT j.id, j.job_key, j.kind, j.payload, j.state, j.attempts, j.attempt_base + j.attempts AS lease, j.result_ref,
           j.error, j.created_at, j.updated_at, j.finished_at
    FROM jobs AS j
    WHERE j.kind = 'application_answer_notify'
      AND (
        j.state = 'created'
        OR (
          j.state IN ('enqueued', 'running', 'posting')
          AND julianday(j.updated_at) <= julianday(?) - ? / 86400000.0
        )
      )
      AND NOT (
        j.attempts < ?
        AND COALESCE(julianday(j.created_at) > julianday(?), 0) = 1
        AND CASE
          WHEN json_valid(j.payload) = 1 THEN CASE
            WHEN json_type(j.payload) = 'object'
              AND json_type(j.payload, '$.application_id') = 'integer'
              AND json_extract(j.payload, '$.application_id') > 0
              AND json_type(j.payload, '$.questions') = 'array'
              AND EXISTS (SELECT 1 FROM json_each(j.payload, '$.questions'))
              AND NOT EXISTS (
                SELECT 1 FROM json_each(j.payload, '$.questions') AS item
                WHERE item.type <> 'integer' OR item.value <= 0
              )
            THEN EXISTS (
              SELECT 1
              FROM application_questions AS q
              INNER JOIN applications AS a ON a.id = q.application_id
              WHERE a.id = json_extract(j.payload, '$.application_id')
                AND q.id IN (SELECT value FROM json_each(j.payload, '$.questions'))
                AND a.thread_id IS NOT NULL
                AND a.review_thread_id IS NULL
                AND a.status IS NOT 'unclaimed'
                AND a.archived_at IS NULL
            )
            ELSE 0
          END
          ELSE 0
        END = 1
      )
    ORDER BY j.updated_at ASC, j.created_at ASC, j.id ASC
    LIMIT 100
  `).bind(input.now, input.staleAfterMs, input.maxAttempts, input.windowCutoff).all<JobRecord>()).results),

      listAnsweredQuestions: (applicationId, idsJson) => tryD1("application-job.listAnsweredQuestions", async () =>
        (await db.prepare(`
        SELECT q.question, q.answer, a.thread_id, a.review_thread_id, a.status, a.archived_at,
               a.discord_username, json_extract(a.answers, '$.character') AS character
        FROM application_questions AS q INNER JOIN applications AS a ON a.id = q.application_id
        WHERE q.application_id = ?
          AND q.id IN (SELECT value FROM json_each(?))
        ORDER BY q.asked_at, q.id
      `).bind(applicationId, idsJson).all<AnswerNoticeRow>()).results),

      readMemberRoleInfo: memberId => tryD1("application-job.readMemberRoleInfo", () =>
        db.prepare("SELECT rank, founding, duties, left_at FROM members WHERE id = ?").bind(memberId).first<AcceptedMemberRoleRow>()),

      listPendingAcceptedSetup: () => tryD1("application-job.listPendingAcceptedSetup", async () =>
        (await db.prepare(`
      SELECT a.id FROM applications AS a
      WHERE a.status = 'accepted' AND a.joined_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':accepted-setup' AND j.state IN ('done', 'failed'))
      ORDER BY a.id LIMIT 10
    `).all<ApplicationIdRow>()).results),

      promoteTrialToOfficer: (dutiesJson, memberId) => tryD1("application-job.promoteTrialToOfficer", async () => {
        await db.prepare("UPDATE members SET rank = 'officer', duties = ? WHERE id = ? AND rank = 'trial' AND left_at IS NULL")
          .bind(dutiesJson, memberId).run();
      }),

      readJobResultRef: jobKey => tryD1("application-job.readJobResultRef", async () => {
        const row = await db.prepare("SELECT result_ref FROM jobs WHERE job_key = ?")
          .bind(jobKey)
          .first<{ readonly result_ref: string | null }>();

        return row?.result_ref;
      }),

      readQuestionTiming: (questionId, applicationId) => tryD1("application-job.readQuestionTiming", () =>
        db.prepare(
          "SELECT asked_at, answered_at FROM application_questions WHERE id = ? AND application_id = ?",
        ).bind(questionId, applicationId).first<QuestionTimingRow>()),

      listUnnamedThreads: () => tryD1("application-job.listUnnamedThreads", async () =>
        (await db.prepare(`
      SELECT a.id, a.discord_username, json_extract(a.answers, '$.character') AS character, a.thread_id, a.review_thread_id
      FROM applications AS a
      WHERE a.status IN ('open', 'awaiting_join') AND (a.thread_id IS NOT NULL OR a.review_thread_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':thread-names' AND j.state IN ('done', 'failed'))
      ORDER BY a.id LIMIT 10
    `).all<UnnamedThreadsRow>()).results),

      listPendingThreadActions: () => tryD1("application-job.listPendingThreadActions", async () =>
        (await db.prepare(`
      SELECT a.id FROM applications AS a
      WHERE a.review_thread_id IS NOT NULL AND a.card_id IS NOT NULL AND a.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':thread-actions' AND j.state IN ('done', 'failed'))
      ORDER BY a.id LIMIT 10
    `).all<ApplicationIdRow>()).results),

      listPendingThreadStaff: () => tryD1("application-job.listPendingThreadStaff", async () =>
        (await db.prepare(`
      SELECT a.id FROM applications AS a
      WHERE a.status IN ('open', 'awaiting_join') AND a.thread_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':thread-staff' AND j.state IN ('done', 'failed'))
      ORDER BY a.id LIMIT 10
    `).all<ApplicationIdRow>()).results),

      listPendingFiledApplicantThreads: () => tryD1("application-job.listPendingFiledApplicantThreads", async () =>
        (await db.prepare(`
      SELECT a.id FROM applications AS a
      WHERE a.archived_at IS NOT NULL AND a.thread_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':applicant-thread-closed' AND j.state IN ('done', 'failed'))
      ORDER BY a.id LIMIT 10
    `).all<ApplicationIdRow>()).results),

      listPendingThreadExtras: () => tryD1("application-job.listPendingThreadExtras", async () =>
        (await db.prepare(`
      SELECT a.id FROM applications AS a
      WHERE a.thread_id IS NOT NULL AND a.review_thread_id IS NOT NULL AND a.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':officer-link' AND j.state IN ('done', 'failed'))
      ORDER BY a.id LIMIT 10
    `).all<ApplicationIdRow>()).results),

      listPendingArchiveButtons: cardLayout => tryD1("application-job.listPendingArchiveButtons", async () =>
        (await db.prepare(`
      SELECT a.id FROM applications AS a
      WHERE a.card_id IS NOT NULL AND a.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':card-refresh:layout:' || ?)
      ORDER BY a.id LIMIT 10
    `).bind(cardLayout).all<ApplicationIdRow>()).results),

      listWaitingReminders: (nudgeCutoff, staleCutoff) => tryD1("application-job.listWaitingReminders", async () =>
        (await db.prepare(`
      SELECT a.id, q.id AS question_id, q.asked_at FROM applications AS a
      INNER JOIN application_questions AS q ON q.application_id = a.id
      WHERE a.status IN ('open', 'awaiting_join') AND a.thread_id IS NOT NULL
        AND q.answered_at IS NULL AND q.message_id IS NOT NULL AND q.asked_at <= ?
        AND q.id = (SELECT MIN(oldest.id) FROM application_questions AS oldest WHERE oldest.application_id = a.id AND oldest.answered_at IS NULL)
        AND (
          NOT EXISTS (SELECT 1 FROM jobs WHERE job_key = 'application:' || a.id || ':nudge:' || q.id AND state IN ('done', 'failed'))
          OR (q.asked_at <= ? AND a.review_thread_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM jobs WHERE job_key = 'application:' || a.id || ':stale:' || q.id))
        )
      ORDER BY q.asked_at, q.id LIMIT 20
    `).bind(nudgeCutoff, staleCutoff).all<WaitingReminderRow>()).results),

      listReviewReminders: cutoff => tryD1("application-job.listReviewReminders", async () =>
        (await db.prepare(`
      SELECT a.id, a.review_thread_id FROM applications AS a
      WHERE a.status IN ('open', 'awaiting_join') AND a.review_thread_id IS NOT NULL AND a.created_at <= ?
        AND NOT EXISTS (SELECT 1 FROM application_human_reviews AS r WHERE r.application_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM jobs AS j WHERE j.job_key = 'application:' || a.id || ':review-reminder' AND j.state IN ('done', 'failed'))
      ORDER BY a.created_at LIMIT 10
    `).bind(cutoff).all<ReviewReminderRow>()).results),
    }));
  }
}
