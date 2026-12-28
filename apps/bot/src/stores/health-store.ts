import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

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

interface CountRow {
  readonly n: number;
}

async function readCount(db: D1Database, sql: string, ...values: readonly (string | number)[]): Promise<number> {
  return (await db.prepare(sql).bind(...values).first<CountRow>())?.n ?? 0;
}

const MISSING_CARDS_SQL = "SELECT id AS application_id FROM applications WHERE card_id IS NULL AND archived_at IS NULL AND status <> 'unclaimed' AND created_at < ?";

const FAILED_JOBS_SQL = "SELECT kind, job_key, attempts FROM jobs WHERE state = 'failed' AND updated_at >= ?";

const STUCK_JOBS_SQL = `SELECT kind, job_key, state, attempts FROM jobs
        WHERE state IN ('created', 'enqueued', 'running', 'posting') AND updated_at < ?1
          AND NOT (kind = 'addon_settlement' AND state = 'created')
          AND CASE WHEN kind = 'addon_settlement' AND state = 'enqueued' AND json_valid(payload)
            THEN COALESCE(json_extract(payload, '$.wake_at'), updated_at) < ?1 ELSE 1 END`;

const MISSED_FAILED_JOBS_SQL = "SELECT kind, job_key, attempts FROM jobs WHERE state = 'failed' AND updated_at >= ? AND updated_at < ?";

const NEXT_RAID_SQL = `
    SELECT id, COALESCE(title, instance) AS title, starts_at FROM raids
    WHERE status <> 'cancelled' AND starts_at > ? ORDER BY starts_at LIMIT 1
  `;

export class HealthStore extends Context.Service<HealthStore, {
  readonly readMissingCards: (since: string) => Effect.Effect<readonly ApplicationProblemRow[], D1Failed>;
  readonly readMissingDrafts: (before: string, since: string) => Effect.Effect<readonly ApplicationProblemRow[], D1Failed>;
  readonly readFailedJobs: (since: string) => Effect.Effect<readonly FailedJobProblemRow[], D1Failed>;
  readonly readStuckJobs: (since: string) => Effect.Effect<readonly StuckJobProblemRow[], D1Failed>;
  readonly readMissedFailedJobs: (since: string, before: string) => Effect.Effect<readonly FailedJobProblemRow[], D1Failed>;
  readonly readDigestSummary: (now: string) => Effect.Effect<DigestSummary, D1Failed>;
  readonly readNextRaidCounts: (raidId: number, raidDate: string) => Effect.Effect<NextRaidCounts, D1Failed>;
  readonly readDigestCounts: (dayAgo: string, stuckSince: string) => Effect.Effect<DigestCounts, D1Failed>;
}>()("tiger/bot/HealthStore") {
  static layer(db: D1Database): Layer.Layer<HealthStore> {
    return Layer.succeed(HealthStore, HealthStore.of({
      readMissingCards: since => tryD1("health.readMissingCards", async () =>
        (await db.prepare(MISSING_CARDS_SQL).bind(since).all<ApplicationProblemRow>()).results),

      readMissingDrafts: (before, since) => tryD1("health.readMissingDrafts", async () =>
        (await db.prepare(`SELECT id AS application_id FROM applications WHERE summary IS NULL AND status IN ('open', 'awaiting_join') AND created_at < ? AND created_at >= '${since}'`)
          .bind(before).all<ApplicationProblemRow>()).results),

      readFailedJobs: since => tryD1("health.readFailedJobs", async () =>
        (await db.prepare(FAILED_JOBS_SQL).bind(since).all<FailedJobProblemRow>()).results),

      readStuckJobs: since => tryD1("health.readStuckJobs", async () =>
        (await db.prepare(STUCK_JOBS_SQL).bind(since).all<StuckJobProblemRow>()).results),

      readMissedFailedJobs: (since, before) => tryD1("health.readMissedFailedJobs", async () =>
        (await db.prepare(MISSED_FAILED_JOBS_SQL).bind(since, before).all<FailedJobProblemRow>()).results),

      readDigestSummary: now => tryD1("health.readDigestSummary", async () => {
        const oldest = await db.prepare("SELECT MIN(created_at) AS created_at FROM applications WHERE status = 'open'")
          .first<{ readonly created_at: string | null }>();

        const nextRaid = await db.prepare(NEXT_RAID_SQL).bind(now).first<NextRaidRow>();

        return {
          oldestApplicationAt: oldest?.created_at ?? null,
          nextRaid,
        };
      }),

      readNextRaidCounts: (raidId, raidDate) => tryD1("health.readNextRaidCounts", async () => ({
        signedUp: await readCount(db, "SELECT COUNT(*) AS n FROM signups AS s JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL WHERE s.raid_id = ? AND s.state IN ('in', 'late')", raidId),
        reserves: await readCount(db, "SELECT COUNT(*) AS n FROM signups AS s JOIN members AS m ON m.id = s.member_id AND m.left_at IS NULL WHERE s.raid_id = ? AND s.state = 'reserve'", raidId),
        absent: await readCount(db, "SELECT COUNT(DISTINCT a.member_id) AS n FROM absences AS a JOIN members AS m ON m.id = a.member_id AND m.left_at IS NULL WHERE a.from_date <= ? AND a.to_date >= ?", raidDate, raidDate),
      })),

      readDigestCounts: (dayAgo, stuckSince) => tryD1("health.readDigestCounts", async () => ({
        applicationsOpen: await readCount(db, "SELECT COUNT(*) AS n FROM applications WHERE status = 'open'"),
        rosterProposals: await readCount(db, "SELECT COUNT(*) AS n FROM raid_roster_proposals WHERE status = 'draft'"),
        trialReviews: await readCount(db, "SELECT COUNT(*) AS n FROM trial_reviews WHERE status = 'open'"),
        returnedMembers: await readCount(db, "SELECT COUNT(*) AS n FROM members WHERE left_at IS NOT NULL AND id IN (SELECT id FROM guild_members_seen)"),
        failedJobs: await readCount(db, "SELECT COUNT(*) AS n FROM jobs WHERE state = 'failed' AND updated_at >= ?", dayAgo),
        stuckJobs: await readCount(db, `SELECT COUNT(*) AS n FROM (${STUCK_JOBS_SQL})`, stuckSince),
      })),
    }));
  }
}
