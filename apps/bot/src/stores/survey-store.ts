import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { D1Failed, tryD1 } from "./d1.ts";

const ACTIVE_RANKS = "'gm', 'officer', 'raider', 'founding', 'trial', 'reserve', 'member'";

const COLUMNS = "id, kind, period, title, questions, audience, state, version, sent_at, expires_at, closed_at, results_delivered_at";

const AUDIENCE_SQL = `SELECT id, display_name FROM members WHERE left_at IS NULL AND survey_optout = 0 AND rank IN (${ACTIVE_RANKS}) AND (? = 'all' OR rank = ? OR crew = ?) ORDER BY id`;

const ON_DEMAND_DRAFT_COUNT_SQL = "(SELECT COUNT(*) FROM survey_campaigns WHERE kind = 'on_demand' AND state = 'draft')";

const SURVEY_AUDIENCES = ["all", "gm", "officer", "raider", "founding", "trial", "reserve", "member", "onyx", "amber"] as const;

const campaignRowSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["monthly", "on_demand"]),
  period: Schema.String,
  title: Schema.String,
  questions: Schema.String,
  audience: Schema.Literals(SURVEY_AUDIENCES),
  state: Schema.Literals(["draft", "open", "closed", "skipped"]),
  version: Schema.Int,
  sent_at: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.String),
  closed_at: Schema.NullOr(Schema.String),
  results_delivered_at: Schema.NullOr(Schema.String),
});

const decodeCampaignRow = Schema.decodeUnknownSync(campaignRowSchema);

const activeCampaignRowSchema = Schema.Struct({
  ...campaignRowSchema.fields,
  total_count: Schema.Int,
});

const decodeActiveCampaignRow = Schema.decodeUnknownSync(activeCampaignRowSchema);

export type SurveyCampaignRow = typeof campaignRowSchema.Type;

export interface ActiveOnDemandPage {
  readonly campaigns: readonly SurveyCampaignRow[];
  readonly total: number;
}

export interface LegacySurveyResponseRow {
  readonly time_used: number;
  readonly expectations: number;
  readonly fairness: number;
  readonly comment: string | null;
}

export interface SurveyRecipientCandidateRow {
  readonly id: string;
  readonly display_name: string;
}

export interface SurveyResponseCounts {
  readonly invited: number;
  readonly answered: number;
}

export interface InsertMonthlyDraftInput {
  readonly id: string;
  readonly period: string;
  readonly title: string;
  readonly questionsJson: string;
  readonly now: string;
}

export interface InsertOnDemandDraftInput {
  readonly id: string;
  readonly period: string;
  readonly questionsJson: string;
  readonly gmId: string;
  readonly now: string;
  readonly maxDrafts: number;
}

export interface UpdateDraftInput {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly audience: string;
  readonly questionsJson: string;
  readonly now: string;
}

export interface ApproveSurveyInput {
  readonly id: string;
  readonly version: number;
  readonly gmId: string;
  readonly audience: string;
  readonly rosterJson: string;
  readonly now: string;
  readonly expiresAt: string;
}

export interface TransitionSurveyInput {
  readonly id: string;
  readonly version: number;
  readonly from: "draft" | "skipped";
  readonly to: "draft" | "skipped";
  readonly now: string;
  readonly maxDrafts: number;
}

export interface SaveAnswerInput {
  readonly campaignId: string;
  readonly memberId: string;
  readonly answersJson: string;
  readonly now: string;
}

export interface PendingSurveyInviteRow {
  readonly campaign_id: string;
  readonly member_id: string;
}

export class SurveyStoreError extends Data.TaggedError("SurveyStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export class SurveyStore extends Context.Service<SurveyStore, {
  readonly listLegacyResponses: (period: string) => Effect.Effect<readonly LegacySurveyResponseRow[], D1Failed>;
  readonly readCampaign: (id: string) => Effect.Effect<SurveyCampaignRow | null, D1Failed>;
  readonly listOnDemandPage: (offset: number) => Effect.Effect<readonly SurveyCampaignRow[], D1Failed>;
  readonly listActiveOnDemand: (offset: number) => Effect.Effect<ActiveOnDemandPage, D1Failed>;
  readonly listUntouchedOnDemandDraft: () => Effect.Effect<readonly SurveyCampaignRow[], D1Failed>;
  readonly isGm: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly isOwnDmChannel: (channelId: string, memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly isGmDmChannel: (channelId: string, memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly insertMonthlyDraftIfMissing: (input: InsertMonthlyDraftInput) => Effect.Effect<void, D1Failed>;
  readonly listRecipients: (audience: string) => Effect.Effect<readonly SurveyRecipientCandidateRow[], D1Failed>;
  readonly responseCounts: (id: string) => Effect.Effect<SurveyResponseCounts | null, D1Failed>;
  readonly insertOnDemandDraft: (input: InsertOnDemandDraftInput) => Effect.Effect<void, D1Failed>;
  readonly updateDraft: (input: UpdateDraftInput) => Effect.Effect<boolean, D1Failed>;
  readonly approveAndFreeze: (input: ApproveSurveyInput) => Effect.Effect<boolean, D1Failed>;
  readonly transitionState: (input: TransitionSurveyInput) => Effect.Effect<boolean, D1Failed>;
  readonly readRecipientOptOut: (campaignId: string, memberId: string) => Effect.Effect<number | null, D1Failed>;
  readonly readAnswer: (campaignId: string, memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly saveAnswer: (input: SaveAnswerInput) => Effect.Effect<boolean, D1Failed>;
  readonly listPendingInvites: (now: string, limit: number) => Effect.Effect<readonly PendingSurveyInviteRow[], D1Failed>;
  readonly markInvited: (campaignId: string, memberId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly closeExpiredOpen: (now: string) => Effect.Effect<void, D1Failed>;
  readonly skipPastMonthlyDrafts: (period: string) => Effect.Effect<void, D1Failed>;
  readonly listCampaignAnswers: (campaignId: string) => Effect.Effect<readonly string[], D1Failed>;
  readonly listDueResults: (maxAttempts: number, limit: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly markResultsDelivered: (campaignId: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly incrementResultsAttempts: (campaignId: string) => Effect.Effect<void, D1Failed>;
  readonly listDuplicateTitles: (period: string) => Effect.Effect<readonly string[], D1Failed>;
}>()("tiger/bot/SurveyStore") {
  static layer(db: D1Database): Layer.Layer<SurveyStore> {
    return Layer.succeed(SurveyStore, SurveyStore.of({
      listLegacyResponses: period => tryD1("survey.listLegacyResponses", async () =>
        (await db.prepare("SELECT time_used, expectations, fairness, comment FROM survey_responses WHERE period = ?").bind(period).all<LegacySurveyResponseRow>()).results),

      readCampaign: id => tryD1("survey.readCampaign", async () => {
        const row = await db.prepare(`SELECT ${COLUMNS} FROM survey_campaigns WHERE id = ?`).bind(id).first();

        return row === null ? null : decodeCampaignRow(row);
      }),

      listOnDemandPage: offset => tryD1("survey.listOnDemandPage", async () => {
        const rows = await db.prepare(`SELECT ${COLUMNS} FROM survey_campaigns WHERE kind = 'on_demand' AND state IN ('draft', 'open', 'skipped') ORDER BY (state = 'draft') DESC, created_at DESC, id LIMIT 6 OFFSET ?`).bind(offset).all();

        return rows.results.map(item => decodeCampaignRow(item));
      }),

      listActiveOnDemand: offset => tryD1("survey.listActiveOnDemand", async () => {
        const rows = await db.prepare(`SELECT ${COLUMNS}, COUNT(*) OVER() AS total_count FROM survey_campaigns WHERE kind = 'on_demand' AND state IN ('draft', 'open') ORDER BY created_at DESC, id LIMIT 4 OFFSET ?`).bind(offset).all();

        if (rows.results.length === 0) {
          if (offset === 0) return { campaigns: [], total: 0 };
          const countRow = await db.prepare("SELECT COUNT(*) AS total FROM survey_campaigns WHERE kind = 'on_demand' AND state IN ('draft', 'open')").first<{ readonly total: number }>();

          return { campaigns: [], total: Number(countRow?.total ?? 0) };
        }

        const decoded = rows.results.map(item => decodeActiveCampaignRow(item));

        return {
          campaigns: decoded.map(({ total_count: _totalCount, ...campaign }) => campaign),
          total: decoded[0]?.total_count ?? 0,
        };
      }),

      listUntouchedOnDemandDraft: () => tryD1("survey.listUntouchedOnDemandDraft", async () => {
        const rows = await db.prepare(`SELECT ${COLUMNS} FROM survey_campaigns WHERE kind = 'on_demand' AND state = 'draft' AND version = 1 ORDER BY created_at, id LIMIT 1`).bind().all();

        return rows.results.map(item => decodeCampaignRow(item));
      }),

      isGm: memberId => tryD1("survey.isGm", async () =>
        await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank = 'gm'").bind(memberId).first() !== null),

      isOwnDmChannel: (channelId, memberId) => tryD1("survey.isOwnDmChannel", async () =>
        await db.prepare("SELECT 1 FROM dm_channels WHERE channel_id = ? AND user_id = ?").bind(channelId, memberId).first() !== null),

      isGmDmChannel: (channelId, memberId) => tryD1("survey.isGmDmChannel", async () =>
        await db.prepare(`SELECT 1 FROM dm_channels d JOIN members m ON m.id = d.user_id
    WHERE d.channel_id = ? AND m.id = ? AND m.rank = 'gm' AND m.left_at IS NULL`).bind(channelId, memberId).first() !== null),

      insertMonthlyDraftIfMissing: input => tryD1("survey.insertMonthlyDraftIfMissing", async () => {
        await db.prepare("INSERT OR IGNORE INTO survey_campaigns (id, kind, period, title, questions, created_by, created_at, updated_at) VALUES (?, 'monthly', ?, ?, ?, 'bot', ?, ?)")
          .bind(input.id, input.period, input.title, input.questionsJson, input.now, input.now).run();
      }),

      listRecipients: audience => tryD1("survey.listRecipients", async () =>
        (await db.prepare(AUDIENCE_SQL).bind(audience, audience, audience).all<SurveyRecipientCandidateRow>()).results),

      responseCounts: id => tryD1("survey.responseCounts", () =>
        db.prepare(`SELECT COUNT(*) AS invited, COUNT(a.member_id) AS answered
    FROM survey_recipients r
    LEFT JOIN survey_answers a ON a.campaign_id = r.campaign_id AND a.member_id = r.member_id
    LEFT JOIN jobs j ON j.id = 'survey-invite:' || r.campaign_id || ':' || r.member_id
    WHERE r.campaign_id = ? AND (j.result_ref IS NOT NULL OR a.member_id IS NOT NULL)`)
          .bind(id).first<SurveyResponseCounts>()),

      insertOnDemandDraft: input => tryD1("survey.insertOnDemandDraft", async () => {
        await db.prepare(`
    INSERT INTO survey_campaigns (id, kind, period, title, questions, created_by, created_at, updated_at)
    SELECT ?, 'on_demand', ?, 'Quick survey', ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM survey_campaigns WHERE kind = 'on_demand' AND state = 'draft' AND version = 1)
      AND ${ON_DEMAND_DRAFT_COUNT_SQL} < ?
  `).bind(input.id, input.period, input.questionsJson, input.gmId, input.now, input.now, input.maxDrafts).run();
      }),

      updateDraft: input => tryD1("survey.updateDraft", async () => {
        const saved = await db.prepare("UPDATE survey_campaigns SET title = ?, audience = ?, questions = ?, version = version + 1, updated_at = ? WHERE id = ? AND state = 'draft' AND version = ?")
          .bind(input.title, input.audience, input.questionsJson, input.now, input.id, input.version).run();

        return saved.meta.changes === 1;
      }),

      approveAndFreeze: input => Effect.suspend(() => {
        const batch = db.batch;

        if (batch === undefined) {
          return Effect.fail(new D1Failed({
            operation: "survey.approveAndFreeze",
            cause: new SurveyStoreError({ operation: "survey.approveAndFreeze", reason: "D1 batch is required for surveys" }),
          }));
        }

        return tryD1("survey.approveAndFreeze", async () => {
          const results = await batch.call(db, [
            db.prepare(`UPDATE survey_campaigns SET state = 'open', version = version + 1, sent_by = ?, sent_at = ?, expires_at = ?, updated_at = ?
      WHERE id = ? AND state = 'draft' AND version = ?
      AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank = 'gm')
      AND (SELECT json_group_array(json_array(id, display_name)) FROM (${AUDIENCE_SQL})) = ?`)
              .bind(input.gmId, input.now, input.expiresAt, input.now, input.id, input.version, input.gmId, input.audience, input.audience, input.audience, input.rosterJson),
            db.prepare("INSERT INTO survey_recipients (campaign_id, member_id) SELECT ?, json_extract(value, '$[0]') FROM json_each(?) WHERE changes() = 1").bind(input.id, input.rosterJson),
          ]);

          return results[0]?.meta.changes === 1;
        });
      }),

      transitionState: input => tryD1("survey.transitionState", async () => {
        const changed = await db.prepare(`UPDATE survey_campaigns SET state = ?1, version = version + 1, updated_at = ?2 WHERE id = ?3 AND state = ?4 AND version = ?5 AND (?1 <> 'draft' OR kind <> 'on_demand' OR ${ON_DEMAND_DRAFT_COUNT_SQL} < ?6)`)
          .bind(input.to, input.now, input.id, input.from, input.version, input.maxDrafts).run();

        return changed.meta.changes === 1;
      }),

      readRecipientOptOut: (campaignId, memberId) => tryD1("survey.readRecipientOptOut", async () => {
        const member = await db.prepare("SELECT m.survey_optout AS optout FROM survey_recipients r JOIN members m ON m.id = r.member_id WHERE r.campaign_id = ? AND r.member_id = ? AND m.left_at IS NULL")
          .bind(campaignId, memberId).first<{ readonly optout: number }>();

        return member === null ? null : member.optout;
      }),

      readAnswer: (campaignId, memberId) => tryD1("survey.readAnswer", async () =>
        (await db.prepare("SELECT answers FROM survey_answers WHERE campaign_id = ? AND member_id = ?").bind(campaignId, memberId).first<{ readonly answers: string }>())?.answers ?? null),

      saveAnswer: input => tryD1("survey.saveAnswer", async () => {
        const saved = await db.prepare(`
    INSERT INTO survey_answers (campaign_id, member_id, answers, answered_at, updated_at)
    SELECT ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM survey_campaigns WHERE id = ? AND state = 'open' AND expires_at > ?)
      AND EXISTS (SELECT 1 FROM survey_recipients r JOIN members m ON m.id = r.member_id WHERE r.campaign_id = ? AND r.member_id = ? AND m.left_at IS NULL AND m.survey_optout = 0)
    ON CONFLICT (campaign_id, member_id) DO UPDATE SET answers = excluded.answers, updated_at = excluded.updated_at
  `).bind(input.campaignId, input.memberId, input.answersJson, input.now, input.now, input.campaignId, input.now, input.campaignId, input.memberId).run();

        return saved.meta.changes === 1;
      }),

      listPendingInvites: (now, limit) => tryD1("survey.listPendingInvites", async () =>
        (await db.prepare(`
    SELECT r.campaign_id, r.member_id FROM survey_recipients r JOIN survey_campaigns c ON c.id = r.campaign_id
    WHERE r.invited_at IS NULL AND c.state = 'open' AND c.expires_at > ? ORDER BY r.campaign_id, r.member_id LIMIT ?
  `).bind(now, limit).all<PendingSurveyInviteRow>()).results),

      markInvited: (campaignId, memberId, now) => tryD1("survey.markInvited", async () => {
        await db.prepare("UPDATE survey_recipients SET invited_at = ? WHERE campaign_id = ? AND member_id = ? AND invited_at IS NULL")
          .bind(now, campaignId, memberId).run();
      }),

      closeExpiredOpen: now => tryD1("survey.closeExpiredOpen", async () => {
        await db.prepare("UPDATE survey_campaigns SET state = 'closed', closed_at = ?, version = version + 1 WHERE state = 'open' AND expires_at <= ?")
          .bind(now, now).run();
      }),

      skipPastMonthlyDrafts: period => tryD1("survey.skipPastMonthlyDrafts", async () => {
        await db.prepare("UPDATE survey_campaigns SET state = 'skipped', version = version + 1 WHERE kind = 'monthly' AND state = 'draft' AND period < ?")
          .bind(period).run();
      }),

      listCampaignAnswers: campaignId => tryD1("survey.listCampaignAnswers", async () =>
        (await db.prepare("SELECT answers FROM survey_answers WHERE campaign_id = ?").bind(campaignId).all<{ readonly answers: string }>()).results.map(item => item.answers)),

      listDueResults: (maxAttempts, limit) => tryD1("survey.listDueResults", async () =>
        (await db.prepare("SELECT id FROM survey_campaigns WHERE state = 'closed' AND results_delivered_at IS NULL AND results_attempts < ? ORDER BY closed_at, id LIMIT ?")
          .bind(maxAttempts, limit).all<{ readonly id: string }>()).results.map(item => item.id)),

      markResultsDelivered: (campaignId, now) => tryD1("survey.markResultsDelivered", async () => {
        await db.prepare("UPDATE survey_campaigns SET results_delivered_at = ? WHERE id = ? AND results_delivered_at IS NULL")
          .bind(now, campaignId).run();
      }),

      incrementResultsAttempts: campaignId => tryD1("survey.incrementResultsAttempts", async () => {
        await db.prepare("UPDATE survey_campaigns SET results_attempts = results_attempts + 1 WHERE id = ?")
          .bind(campaignId).run();
      }),

      listDuplicateTitles: period => tryD1("survey.listDuplicateTitles", async () =>
        (await db.prepare(`SELECT title FROM survey_campaigns
        WHERE (kind = 'on_demand' AND state IN ('draft', 'open', 'skipped')) OR (kind = 'monthly' AND period = ?)
        GROUP BY title COLLATE NOCASE HAVING COUNT(*) > 1`).bind(period).all<{ readonly title: string }>()).results.map(row => row.title)),
    }));
  }
}
