import type { D1Database, D1Result } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";

const applicationProblemSchema = Schema.Struct({
  application_id: Schema.Finite,
});

const failedJobProblemSchema = Schema.Struct({
  kind: Schema.String,
  job_key: Schema.String,
  attempts: Schema.Finite,
});

const stuckJobProblemSchema = Schema.Struct({
  kind: Schema.String,
  job_key: Schema.String,
  state: Schema.String,
  attempts: Schema.Finite,
});

const nextRaidSchema = Schema.Struct({
  id: Schema.Finite,
  title: Schema.String,
  starts_at: Schema.String,
});

const oldestApplicationSchema = Schema.Struct({
  created_at: Schema.NullOr(Schema.String),
});

const decodeApplicationProblems = Schema.decodeUnknownSync(Schema.Array(applicationProblemSchema));

const decodeFailedJobProblems = Schema.decodeUnknownSync(Schema.Array(failedJobProblemSchema));

const decodeStuckJobProblems = Schema.decodeUnknownSync(Schema.Array(stuckJobProblemSchema));

const decodeNextRaidRows = Schema.decodeUnknownSync(Schema.Array(nextRaidSchema));

const decodeOldestApplicationRows = Schema.decodeUnknownSync(Schema.Array(oldestApplicationSchema));

function readBatchResults(
  batch: readonly D1Result[],
  expected: number,
  operation: string,
): readonly (readonly unknown[])[] {
  if (!Array.isArray(batch) || batch.length !== expected) {
    throw new Error(`${operation}: expected ${expected} D1 batch results, got ${Array.isArray(batch) ? batch.length : "non-array"}`);
  }

  return batch.map((entry, index) => {
    if (entry === undefined || entry === null || entry.success === false || !Array.isArray(entry.results)) {
      throw new Error(`${operation}: D1 batch slot ${index} failed or returned invalid results`);
    }

    return entry.results;
  });
}

export interface ApplicationProblemRow {
  readonly application_id: number;
}

export interface FailedJobProblemRow {
  readonly kind: string;
  readonly job_key: string;
  readonly attempts: number;
}

export interface StuckJobProblemRow {
  readonly kind: string;
  readonly job_key: string;
  readonly state: string;
  readonly attempts: number;
}

export type HealthCheckRow = ApplicationProblemRow | FailedJobProblemRow | StuckJobProblemRow;

export interface HealthCheckSnapshotInput {
  readonly cardBefore: string;
  readonly draftBefore: string;
  readonly draftSince: string;
  readonly failedSince: string;
  readonly stuckBefore: string;
  readonly missedSince: string;
}

export interface HealthCheckSnapshot {
  readonly missingCards: readonly ApplicationProblemRow[];
  readonly missingDrafts: readonly ApplicationProblemRow[];
  readonly failedJobs: readonly FailedJobProblemRow[];
  readonly stuckJobs: readonly StuckJobProblemRow[];
  readonly missedFailedJobs: readonly FailedJobProblemRow[];
}

export interface NextRaidRow {
  readonly id: number;
  readonly title: string;
  readonly starts_at: string;
}

export interface DigestSummary {
  readonly oldestApplicationAt: string | null;
  readonly nextRaid: NextRaidRow | null;
}

export interface NextRaidCounts {
  readonly signedUp: number;
  readonly reserves: number;
  readonly absent: number;
}

export interface DigestCounts {
  readonly applicationsOpen: number;
  readonly rosterProposals: number;
  readonly trialReviews: number;
  readonly returnedMembers: number;
  readonly failedJobs: number;
  readonly stuckJobs: number;
}

const MISSING_CARDS_SQL = "SELECT id AS application_id FROM applications WHERE card_id IS NULL AND archived_at IS NULL AND status <> 'unclaimed' AND created_at < ?";

const MISSING_DRAFTS_SQL = "SELECT id AS application_id FROM applications WHERE summary IS NULL AND status IN ('open', 'awaiting_join') AND created_at < ? AND created_at >= ?";

const FAILED_JOBS_SQL = "SELECT kind, job_key, attempts FROM jobs WHERE state = 'failed' AND updated_at >= ?";

const STUCK_JOBS_SQL = `SELECT kind, job_key, state, attempts FROM jobs
        WHERE state IN ('created', 'enqueued', 'running', 'posting') AND updated_at < ?1
          AND NOT (kind = 'addon_settlement' AND state = 'created')
          AND CASE WHEN kind = 'addon_settlement' AND state = 'enqueued' AND json_valid(payload)
            THEN COALESCE(json_extract(payload, '$.wake_at'), updated_at) < ?1 ELSE 1 END`;

const MISSED_FAILED_JOBS_SQL = "SELECT kind, job_key, attempts FROM jobs WHERE state = 'failed' AND updated_at >= ? AND updated_at < ?";

const OLDEST_APPLICATION_SQL = "SELECT MIN(created_at) AS created_at FROM applications WHERE status = 'open'";

const NEXT_RAID_SQL = `
    SELECT id, COALESCE(title, instance) AS title, starts_at FROM raids
    WHERE status <> 'cancelled' AND starts_at > ? ORDER BY starts_at LIMIT 1
  `;

const NEXT_RAID_COUNTS_SQL = `SELECT
  (SELECT COUNT(*) FROM signups AS s JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL WHERE s.raid_id = ?1 AND s.state IN ('in', 'late')) AS signedUp,
  (SELECT COUNT(*) FROM signups AS s JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL WHERE s.raid_id = ?1 AND s.state = 'reserve') AS reserves,
  (SELECT COUNT(DISTINCT a.member_id) FROM absences AS a JOIN members AS m ON m.id = a.member_id AND m.left_at IS NULL WHERE a.from_date <= ?2 AND a.to_date >= ?2) AS absent`;

const DIGEST_COUNTS_SQL = `SELECT
  (SELECT COUNT(*) FROM applications WHERE status = 'open') AS applicationsOpen,
  (SELECT COUNT(*) FROM raid_roster_proposals WHERE status = 'draft') AS rosterProposals,
  (SELECT COUNT(*) FROM trial_reviews WHERE status = 'open') AS trialReviews,
  (SELECT COUNT(*) FROM members WHERE left_at IS NOT NULL AND id IN (SELECT id FROM guild_members_seen)) AS returnedMembers,
  (SELECT COUNT(*) FROM jobs WHERE state = 'failed' AND updated_at >= ?2) AS failedJobs,
  (SELECT COUNT(*) FROM (${STUCK_JOBS_SQL})) AS stuckJobs`;

export class HealthStore extends Context.Service<HealthStore, {
  readonly readMissingCards: (since: string) => Effect.Effect<readonly ApplicationProblemRow[], D1Failed>;
  readonly readMissingDrafts: (before: string, since: string) => Effect.Effect<readonly ApplicationProblemRow[], D1Failed>;
  readonly readFailedJobs: (since: string) => Effect.Effect<readonly FailedJobProblemRow[], D1Failed>;
  readonly readStuckJobs: (since: string) => Effect.Effect<readonly StuckJobProblemRow[], D1Failed>;
  readonly readMissedFailedJobs: (since: string, before: string) => Effect.Effect<readonly FailedJobProblemRow[], D1Failed>;
  readonly readHealthCheckSnapshot: (input: HealthCheckSnapshotInput) => Effect.Effect<HealthCheckSnapshot, D1Failed>;
  readonly readDigestSummary: (now: string) => Effect.Effect<DigestSummary, D1Failed>;
  readonly readNextRaidCounts: (raidId: number, raidDate: string) => Effect.Effect<NextRaidCounts, D1Failed>;
  readonly readDigestCounts: (dayAgo: string, stuckSince: string) => Effect.Effect<DigestCounts, D1Failed>;
}>()("tiger/bot/HealthStore") {
  static layer(db: D1Database): Layer.Layer<HealthStore> {
    return Layer.succeed(HealthStore, HealthStore.of({
      readMissingCards: since => tryD1("health.readMissingCards", async () =>
        (await db.prepare(MISSING_CARDS_SQL).bind(since).all<ApplicationProblemRow>()).results),

      readMissingDrafts: (before, since) => tryD1("health.readMissingDrafts", async () =>
        (await db.prepare(MISSING_DRAFTS_SQL).bind(before, since).all<ApplicationProblemRow>()).results),

      readFailedJobs: since => tryD1("health.readFailedJobs", async () =>
        (await db.prepare(FAILED_JOBS_SQL).bind(since).all<FailedJobProblemRow>()).results),

      readStuckJobs: since => tryD1("health.readStuckJobs", async () =>
        (await db.prepare(STUCK_JOBS_SQL).bind(since).all<StuckJobProblemRow>()).results),

      readMissedFailedJobs: (since, before) => tryD1("health.readMissedFailedJobs", async () =>
        (await db.prepare(MISSED_FAILED_JOBS_SQL).bind(since, before).all<FailedJobProblemRow>()).results),

      readHealthCheckSnapshot: input => tryD1("health.readHealthCheckSnapshot", async () => {
        const cardsStmt = db.prepare(MISSING_CARDS_SQL).bind(input.cardBefore);
        const draftsStmt = db.prepare(MISSING_DRAFTS_SQL).bind(input.draftBefore, input.draftSince);
        const failedStmt = db.prepare(FAILED_JOBS_SQL).bind(input.failedSince);
        const stuckStmt = db.prepare(STUCK_JOBS_SQL).bind(input.stuckBefore);
        const missedStmt = db.prepare(MISSED_FAILED_JOBS_SQL).bind(input.missedSince, input.failedSince);

        if (db.batch !== undefined) {
          const [cards, drafts, failed, stuck, missed] = readBatchResults(
            await db.batch([
              cardsStmt,
              draftsStmt,
              failedStmt,
              stuckStmt,
              missedStmt,
            ]),
            5,
            "health.readHealthCheckSnapshot",
          );

          return {
            missingCards: decodeApplicationProblems(cards),
            missingDrafts: decodeApplicationProblems(drafts),
            failedJobs: decodeFailedJobProblems(failed),
            stuckJobs: decodeStuckJobProblems(stuck),
            missedFailedJobs: decodeFailedJobProblems(missed),
          };
        }

        const [cards, drafts, failed, stuck, missed] = await Promise.all([
          cardsStmt.all<ApplicationProblemRow>(),
          draftsStmt.all<ApplicationProblemRow>(),
          failedStmt.all<FailedJobProblemRow>(),
          stuckStmt.all<StuckJobProblemRow>(),
          missedStmt.all<FailedJobProblemRow>(),
        ]);

        return {
          missingCards: cards.results,
          missingDrafts: drafts.results,
          failedJobs: failed.results,
          stuckJobs: stuck.results,
          missedFailedJobs: missed.results,
        };
      }),

      readDigestSummary: now => tryD1("health.readDigestSummary", async () => {
        const oldestStmt = db.prepare(OLDEST_APPLICATION_SQL);
        const nextRaidStmt = db.prepare(NEXT_RAID_SQL).bind(now);

        if (db.batch !== undefined) {
          const [oldestRows, nextRaidRows] = readBatchResults(
            await db.batch([oldestStmt, nextRaidStmt]),
            2,
            "health.readDigestSummary",
          );

          const [oldest] = decodeOldestApplicationRows(oldestRows);
          const [nextRaid] = decodeNextRaidRows(nextRaidRows);

          return {
            oldestApplicationAt: oldest?.created_at ?? null,
            nextRaid: nextRaid ?? null,
          };
        }

        const oldest = await oldestStmt.first<{ readonly created_at: string | null }>();
        const nextRaid = await nextRaidStmt.first<NextRaidRow>();

        return {
          oldestApplicationAt: oldest?.created_at ?? null,
          nextRaid,
        };
      }),

      readNextRaidCounts: (raidId, raidDate) => tryD1("health.readNextRaidCounts", async () => {
        const row = await db.prepare(NEXT_RAID_COUNTS_SQL).bind(raidId, raidDate).first<NextRaidCounts>();

        return {
          signedUp: row?.signedUp ?? 0,
          reserves: row?.reserves ?? 0,
          absent: row?.absent ?? 0,
        };
      }),

      readDigestCounts: (dayAgo, stuckSince) => tryD1("health.readDigestCounts", async () => {
        const row = await db.prepare(DIGEST_COUNTS_SQL).bind(stuckSince, dayAgo).first<DigestCounts>();

        return {
          applicationsOpen: row?.applicationsOpen ?? 0,
          rosterProposals: row?.rosterProposals ?? 0,
          trialReviews: row?.trialReviews ?? 0,
          returnedMembers: row?.returnedMembers ?? 0,
          failedJobs: row?.failedJobs ?? 0,
          stuckJobs: row?.stuckJobs ?? 0,
        };
      }),
    }));
  }
}
