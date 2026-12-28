import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface WriteAgentRunUsageInput {
  readonly runKey: Uint8Array;
  readonly day: string;
  readonly kind: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly outputTokens: number;
  readonly modelRounds: number;
  readonly toolCalls: number;
  readonly elapsedMs: number;
  readonly outcome: string;
}

export interface AgentUsageGroupRow {
  readonly kind: string;
  readonly model: string;
  readonly runs: number;
}

export interface AgentUsageTotalsRow {
  readonly runs: number;
  readonly input: number;
  readonly cached: number;
  readonly written: number;
  readonly output: number;
  readonly average: number;
  readonly largest: number;
  readonly budget: number;
  readonly errors: number;
}

export interface FailingKindRow {
  readonly kind: string;
  readonly days: number;
}

export interface EvalScoreRow {
  readonly revision: string;
  readonly case_count: number;
  readonly passed: number;
  readonly judged: number;
}

export interface EvalRegressionRow {
  readonly case_id: string;
  readonly failed_checks: string | null;
  readonly judge_reason: string | null;
  readonly checks_passed: number;
  readonly checks_total: number;
  readonly judge_passed: number | null;
}

export interface EvalRunRow {
  readonly revision: string;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export interface InsertEvalCaseInput {
  readonly revision: string;
  readonly caseId: string;
  readonly checksPassed: number;
  readonly checksTotal: number;
  readonly judgePassed: number | null;
  readonly failedChecks: string | null;
  readonly judgeReason: string | null;
}

export interface AgentUsageService {
  readonly writeRunUsage: (input: WriteAgentRunUsageInput) => Effect.Effect<void, D1Failed>;
  readonly readUsageGroups: (day: string) => Effect.Effect<readonly AgentUsageGroupRow[], D1Failed>;
  readonly readUsageTotals: (day: string) => Effect.Effect<AgentUsageTotalsRow | null, D1Failed>;
  readonly readFailingKinds: (day: string) => Effect.Effect<readonly FailingKindRow[], D1Failed>;
  readonly readEvalScores: () => Effect.Effect<readonly EvalScoreRow[], D1Failed>;
  readonly readEvalRegressions: (previousRevision: string, currentRevision: string) => Effect.Effect<readonly EvalRegressionRow[], D1Failed>;
  readonly readEvalActor: (role: string) => Effect.Effect<string | null, D1Failed>;
  readonly readEvalRaider: (roles: readonly string[]) => Effect.Effect<string | null, D1Failed>;
  readonly readLatestLiveStrategyThread: () => Effect.Effect<string | null, D1Failed>;
  readonly insertEvalCase: (input: InsertEvalCaseInput) => Effect.Effect<void, D1Failed>;
  readonly readEvalRun: (revision: string) => Effect.Effect<EvalRunRow | null, D1Failed>;
  readonly listScoredEvalCases: (revision: string) => Effect.Effect<readonly { readonly case_id: string }[], D1Failed>;
  readonly insertUnfinishedEvalCase: (revision: string, caseId: string, checksTotal: number) => Effect.Effect<void, D1Failed>;
  readonly finishEvalRun: (now: string, revision: string) => Effect.Effect<void, D1Failed>;
  readonly insertEvalRun: (revision: string, startedAt: string, caseCount: number) => Effect.Effect<void, D1Failed>;
  readonly hasEvalCase: (revision: string, caseId: string) => Effect.Effect<boolean, D1Failed>;
}

export class AgentUsageStore extends Context.Service<AgentUsageStore, AgentUsageService>()("tiger/bot/AgentUsageStore") {
  static layer(db: D1Database): Layer.Layer<AgentUsageStore> {
    return Layer.succeed(AgentUsageStore, AgentUsageStore.of({
      writeRunUsage: input => Effect.asVoid(tryD1("agent-usage.writeRunUsage", () =>
        db.prepare(`INSERT INTO agent_run_usage
      (run_key, day, kind, model, input_tokens, cached_input, cache_write, output_tokens, model_rounds, tool_calls, elapsed_ms, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_key) DO UPDATE SET day = excluded.day, model = excluded.model, input_tokens = excluded.input_tokens,
        cached_input = excluded.cached_input, cache_write = excluded.cache_write, output_tokens = excluded.output_tokens,
        model_rounds = excluded.model_rounds, tool_calls = excluded.tool_calls, elapsed_ms = excluded.elapsed_ms, outcome = excluded.outcome
      WHERE agent_run_usage.outcome = 'error' AND excluded.outcome <> 'error'`)
          .bind(
            input.runKey, input.day, input.kind, input.model,
            input.inputTokens, input.cachedInput, input.cacheWrite, input.outputTokens,
            input.modelRounds, input.toolCalls, input.elapsedMs, input.outcome,
          ).run())),

      readUsageGroups: day => tryD1("agent-usage.readUsageGroups", async () =>
        (await db.prepare("SELECT kind, model, COUNT(*) AS runs FROM agent_run_usage WHERE day = ? GROUP BY kind, model ORDER BY runs DESC, kind, model")
          .bind(day).all<AgentUsageGroupRow>()).results),

      readUsageTotals: day => tryD1("agent-usage.readUsageTotals", () =>
        db.prepare(`SELECT COUNT(*) AS runs, SUM(input_tokens) AS input, SUM(cached_input) AS cached,
      SUM(cache_write) AS written, SUM(output_tokens) AS output, AVG(input_tokens + output_tokens) AS average,
      MAX(input_tokens + output_tokens) AS largest, SUM(outcome = 'budget') AS budget, SUM(outcome = 'error') AS errors
      FROM agent_run_usage WHERE day = ? HAVING COUNT(*) > 0`).bind(day).first<AgentUsageTotalsRow>()),

      readFailingKinds: day => tryD1("agent-usage.readFailingKinds", async () =>
        (await db.prepare(`SELECT kind, COUNT(DISTINCT day) AS days FROM agent_run_usage AS run
      WHERE day <= ?1 AND day > COALESCE((SELECT MAX(good.day) FROM agent_run_usage AS good
        WHERE good.kind = run.kind AND good.outcome <> 'error' AND good.day <= ?1), '')
      GROUP BY kind HAVING MAX(day) = ?1 AND COUNT(DISTINCT day) >= 2 ORDER BY kind`)
          .bind(day).all<FailingKindRow>()).results),

      readEvalScores: () => tryD1("agent-usage.readEvalScores", async () =>
        (await db.prepare(`SELECT r.revision, r.case_count,
    SUM(CASE WHEN c.checks_passed = c.checks_total AND c.judge_passed = 1 THEN 1 ELSE 0 END) AS passed,
    COUNT(c.judge_passed) AS judged
    FROM agent_eval_runs r JOIN agent_eval_cases c ON c.revision = r.revision
    WHERE r.finished_at IS NOT NULL
    GROUP BY r.revision ORDER BY r.finished_at DESC, r.started_at DESC LIMIT 2`).all<EvalScoreRow>()).results),

      readEvalRegressions: (previousRevision, currentRevision) => tryD1("agent-usage.readEvalRegressions", async () =>
        (await db.prepare(`SELECT c.case_id, c.failed_checks, c.judge_reason,
    c.checks_passed, c.checks_total, c.judge_passed
    FROM agent_eval_cases c JOIN agent_eval_cases p ON p.case_id = c.case_id AND p.revision = ?
    WHERE c.revision = ? AND p.checks_passed = p.checks_total AND p.judge_passed = 1
      AND (c.checks_passed <> c.checks_total OR c.judge_passed IS NOT 1)
    ORDER BY c.case_id`).bind(previousRevision, currentRevision).all<EvalRegressionRow>()).results),

      readEvalActor: role => tryD1("agent-usage.readEvalActor", async () =>
        (await db.prepare(`SELECT id FROM members
    WHERE left_at IS NULL AND CASE WHEN ? = 'officer' THEN rank = 'officer' ELSE rank IN ('raider', 'member', 'reserve', 'founding', 'trial') END
    ORDER BY id LIMIT 1`).bind(role).first<{ readonly id: string }>())?.id ?? null),

      readEvalRaider: roles => tryD1("agent-usage.readEvalRaider", async () =>
        (await db.prepare(`SELECT m.id FROM signups s
    JOIN members m ON m.id = s.member_id AND m.left_at IS NULL
    JOIN characters c ON c.id = s.character_id AND c.archived_at IS NULL AND c.role IN (SELECT value FROM json_each(?))
    WHERE s.state = 'in' AND s.raid_id = (SELECT r.id FROM raids r WHERE r.status <> 'cancelled' AND r.held_until IS NULL
      AND EXISTS (SELECT 1 FROM raid_wcl_reports w WHERE w.raid_id = r.id) ORDER BY r.starts_at DESC, r.id DESC LIMIT 1)
    ORDER BY m.id LIMIT 1`).bind(JSON.stringify(roles)).first<{ readonly id: string }>())?.id ?? null),

      readLatestLiveStrategyThread: () => tryD1("agent-usage.readLatestLiveStrategyThread", async () =>
        (await db.prepare("SELECT thread_id FROM boss_strategies WHERE status = 'live' ORDER BY created_at DESC LIMIT 1").first<{ readonly thread_id: string }>())?.thread_id ?? null),

      insertEvalCase: input => Effect.asVoid(tryD1("agent-usage.insertEvalCase", () =>
        db.prepare(`INSERT OR IGNORE INTO agent_eval_cases
    (revision, case_id, checks_passed, checks_total, judge_passed, failed_checks, judge_reason) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .bind(input.revision, input.caseId, input.checksPassed, input.checksTotal, input.judgePassed, input.failedChecks, input.judgeReason).run())),

      readEvalRun: revision => tryD1("agent-usage.readEvalRun", () =>
        db.prepare("SELECT revision, started_at, finished_at FROM agent_eval_runs WHERE revision = ?").bind(revision).first<EvalRunRow>()),

      listScoredEvalCases: revision => tryD1("agent-usage.listScoredEvalCases", async () =>
        (await db.prepare("SELECT case_id FROM agent_eval_cases WHERE revision = ?").bind(revision).all<{ readonly case_id: string }>()).results),

      insertUnfinishedEvalCase: (revision, caseId, checksTotal) => Effect.asVoid(tryD1("agent-usage.insertUnfinishedEvalCase", () =>
        db.prepare(`INSERT OR IGNORE INTO agent_eval_cases (revision, case_id, checks_passed, checks_total, failed_checks)
        VALUES (?, ?, 0, ?, 'case did not finish')`)
          .bind(revision, caseId, checksTotal).run())),

      finishEvalRun: (now, revision) => Effect.asVoid(tryD1("agent-usage.finishEvalRun", () =>
        db.prepare("UPDATE agent_eval_runs SET finished_at = ? WHERE revision = ? AND finished_at IS NULL").bind(now, revision).run())),

      insertEvalRun: (revision, startedAt, caseCount) => Effect.asVoid(tryD1("agent-usage.insertEvalRun", () =>
        db.prepare("INSERT OR IGNORE INTO agent_eval_runs (revision, started_at, case_count) VALUES (?, ?, ?)")
          .bind(revision, startedAt, caseCount).run())),

      hasEvalCase: (revision, caseId) => tryD1("agent-usage.hasEvalCase", async () =>
        await db.prepare("SELECT 1 FROM agent_eval_cases WHERE revision = ? AND case_id = ?").bind(revision, caseId).first() !== null),
    }));
  }
}
