import type { DiscordFetch } from "@tiger/core/discord";
import { Temporal } from "@js-temporal/polyfill";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import type { TextInput } from "@tiger/core/application";
import { AgentUsageStore, type EvalScoreRow } from "./stores/agent-usage-store.ts";
import { BotHistoryStore } from "./stores/bot-history-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import type { BotRunUsage, PiBotService } from "@tiger/core/pi-bot";
import { runPiTools } from "@tiger/core/pi-tools-client";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { TextModelOutput, TextToolLoopOptions } from "@tiger/core/text-model";
import { skillOutcome } from "./skill-usage.ts";
import { AGENT_EVAL_CASES } from "./agent-eval-cases.ts";
import { commandReply, type CommandInput, type CommandContext } from "./command-context.ts";

import { queueDirectMessage } from "./raid-post-queue.ts";
import { toolFailure } from "./store-effects.ts";
import { adminRead } from "./discord-calls.ts";

type RunKind = "member chat" | "officer chat" | "roster help" | "live pull" | "raid summary" | "news" | "eval" | "eval judge";

type RunUsage = Pick<BotRunUsage, "elapsedMs" | "outcome"> & Partial<Omit<BotRunUsage, "elapsedMs" | "outcome" | "model">>;

type UsageEnv = { readonly PI_AGENT: PiBotService };

type OwnerEnv = { readonly DISCORD_BOT_TOKEN: string; readonly DISCORD_GUILD_ID: string };

type ReportEnv = OwnerEnv & {
  readonly JOBS?: { send(message: { id: string }): Promise<void> } | undefined;
  readonly AGENT_USAGE_REPORT?: string;
};

const guildOwnerSchema = Schema.Struct({ owner_id: Snowflake });

const decodeGuildOwner = Schema.decodeUnknownSync(guildOwnerSchema);

const number = (value: number): string => value.toLocaleString("en-US");

const guildTime = (now: string) => Temporal.Instant.from(now).toZonedDateTimeISO(GUILD_TIME_ZONE);

const REPORT_LIMIT = 1_799;

export function runTrackedAgent<E = never, R = never>(
  env: UsageEnv,
  run: { readonly id: string; readonly actor: string; readonly kind: RunKind; readonly chat?: { readonly requestId: string; readonly suggested: string | null } },
  input: TextInput,
  options: TextToolLoopOptions<E, R>,
): Effect.Effect<TextModelOutput, D1Failed, AgentUsageStore | BotHistoryStore | R> {
  return Effect.gen(function* () {
    const started = Date.now();

    const exit = yield* Effect.exit(runPiTools(env.PI_AGENT, run.id, run.actor, input, { ...options, reportUsage: true }).pipe(
      Effect.mapError(cause => new D1Failed({ operation: "agent-usage.runPiTools", cause: toolFailure(cause) })),
    ));

    const output = Exit.isSuccess(exit) ? exit.value : undefined;
    const finished = Date.now();
    const usage = output?.usage;
    const outcome = usage?.outcome ?? (output?.limit !== undefined ? "budget" : (output?.response === null || output?.response === undefined) ? "error" : "reply");

    if (run.chat && (run.kind === "member chat" || run.kind === "officer chat")) {
      const { requestId, suggested } = run.chat;

      yield* skillOutcome(requestId, run.kind === "officer chat", suggested).pipe(
        Effect.tap(skills => Effect.sync(() => {
          console.log(JSON.stringify({ event: "agent_skill_outcome", run: requestId, outcome, ...skills }));
        })),
        Effect.catch(() => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "agent_skill_outcome_unavailable", run: requestId }));
        })),
      );
    }

    yield* writeAgentUsage({ id: run.id, kind: run.kind, model: usage?.model ?? options.model ?? "unknown" }, finished, {
      ...usage, elapsedMs: usage?.elapsedMs ?? finished - started, outcome,
    });

    return yield* exit;
  });
}

export function writeAgentUsage(
  run: { readonly id: string; readonly kind: RunKind; readonly model: string },
  finished: number,
  usage: RunUsage,
): Effect.Effect<void, never, AgentUsageStore> {
  return Effect.gen(function* () {
    const runKey = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(run.id))),
      catch: cause => cause,
    });

    const day = guildTime(new Date(finished).toISOString()).toPlainDate().toString();

    yield* Effect.flatMap(AgentUsageStore, store => store.writeRunUsage({
      runKey,
      day,
      kind: run.kind,
      model: run.model,
      inputTokens: usage.inputTokens ?? 0,
      cachedInput: usage.cachedInputTokens ?? 0,
      cacheWrite: usage.cacheWriteTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      modelRounds: usage.modelRounds ?? 0,
      toolCalls: usage.toolCalls ?? 0,
      elapsedMs: usage.elapsedMs,
      outcome: usage.outcome,
    }));
  }).pipe(
    Effect.catch(() => Effect.sync(() => {
      console.warn(JSON.stringify({ event: "agent_usage_save_failed", kind: run.kind }));
    })),
  );
}

export const guildOwnerId = (env: OwnerEnv, transport: DiscordFetch): Effect.Effect<string, D1Failed> =>
  adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}`, decodeGuildOwner).pipe(
    Effect.map(guild => guild.owner_id),
    Effect.mapError(cause => new D1Failed({ operation: "agent-usage.guildOwnerId", cause })),
  );

function formatEvalScores(scores: readonly EvalScoreRow[]): string {
  const lines = scores.map(row => `${row.passed}/${row.case_count} passed (${row.judged} judged, ${row.revision.slice(0, 7)})`);

  return lines.length === 0 ? "Eval has no scores yet." : `Eval · ${lines.join(" · Previous ")}`;
}

function evalRegressions(scores: readonly EvalScoreRow[]): Effect.Effect<string[], D1Failed, AgentUsageStore> {
  const [current, previous] = scores;

  if (current === undefined || previous === undefined) return Effect.succeed([]);

  return Effect.map(Effect.flatMap(AgentUsageStore, store => store.readEvalRegressions(previous.revision, current.revision)), results => {
    if (results.length === 0 && previous.passed - current.passed < 2) return [];

    const lines = ["**Needs a look**", formatEvalScores(scores)];

    for (const row of results.slice(0, 3)) {
      const skill = AGENT_EVAL_CASES.find(item => item.id === row.case_id)?.skill ?? "unknown skill";
      const checks = row.failed_checks ?? (row.checks_passed === row.checks_total ? null : "checks failed");

      const reason = row.judge_reason ?? (Match.value(row.judge_passed).pipe(
        Match.when(null, () => "no score"),
        Match.when(0, () => "did not pass"),
        Match.orElse(() => null),
      ));

      const checkLine = checks && checks.length > 180 ? `${checks.slice(0, 179)}…` : checks;
      const detail = [checkLine, reason && `judge: ${reason}`].filter(Boolean).join("; ");
      lines.push(`${row.case_id} → ${skill}: ${detail}`);
    }

    if (results.length > 3) lines.push(`+${results.length - 3} more`);

    return lines;
  });
}

export function usageReport(now: string): Effect.Effect<string, D1Failed, AgentUsageStore> {
  const day = guildTime(now).toPlainDate().subtract({ days: 1 }).toString();

  return Effect.gen(function* () {
    const store = yield* AgentUsageStore;

    const [groups, totals, scores] = yield* Effect.all([
      store.readUsageGroups(day),
      store.readUsageTotals(day),
      store.readEvalScores(),
    ], { concurrency: "unbounded" });

    const regressions = yield* evalRegressions(scores);
    const heading = `**Agent usage · ${day}**`;
    const report = [...regressions, heading];
    const evalLine = regressions.length === 0 ? [formatEvalScores(scores)] : [];

    if (!totals?.runs) return [...report, "No runs.", ...evalLine].join("\n");
    const cacheShare = totals.input > 0 ? (100 * totals.cached / totals.input).toFixed(1) : "0";

    report.push(
      `Runs ${number(totals.runs)} · Budget stops ${number(totals.budget)} · Errors ${number(totals.errors)}`,
      `${number(totals.input)} input · ${number(totals.cached)} cached (${cacheShare}%) · ${number(totals.written)} cache write · ${number(totals.output)} output`,
      `Per run · ${number(Math.round(totals.average))} average · ${number(totals.largest)} largest (input + output)`,
      ...evalLine,
    );

    for (const [index, group] of groups.entries()) {
      const line = `${group.kind} · ${group.model} · ${number(group.runs)}`;
      const remaining = groups.length - index;
      const footer = remaining > 1 ? [`… ${remaining - 1} more groups`] : [];

      if ([...report, line, ...footer].join("\n").length > REPORT_LIMIT) {
        report.push(`… ${remaining} more groups`);
        break;
      }

      report.push(line);
    }

    return report.join("\n");
  });
}

function queueFailureAlert(env: OwnerEnv & { readonly JOBS: NonNullable<ReportEnv["JOBS"]> }, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, AgentUsageStore | JobsStore> {
  const today = guildTime(now).toPlainDate();

  return Effect.gen(function* () {
    const failing = yield* Effect.flatMap(AgentUsageStore, store => store.readFailingKinds(today.subtract({ days: 1 }).toString()));

    if (failing.length === 0) return;
    const userId = yield* guildOwnerId(env, transport);

    const content = [
      "**The bot's AI model keeps failing**",
      ...failing.map(row => `- ${row.kind}: every try failed on the last ${row.days} days it ran`),
      "People may get a plainer backup answer, so this can be easy to miss. You get this message each morning after a day with failures, until it works again.",
    ].join("\n");

    yield* queueDirectMessage(env, { jobId: `agent-failing:${today}`, userId, fallbackChannelId: null }, { content, allowed_mentions: { parse: [] } }, now);
  });
}

export function runAgentUsageReport(env: ReportEnv, transport: DiscordFetch, now: string): Effect.Effect<void, D1Failed, AgentUsageStore | JobsStore> {
  const local = guildTime(now);
  const jobId = `agent-usage:${local.toPlainDate()}`;

  if (env.AGENT_USAGE_REPORT !== "on" || env.JOBS === undefined || local.hour < 9) return Effect.void;
  const jobsQueue = env.JOBS;

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;

    if ((yield* jobs.get({ member_id: "agent-usage" }, { id: jobId })) !== null) return;

    yield* queueFailureAlert({ ...env, JOBS: jobsQueue }, transport, now);

    const [userId, content] = yield* Effect.all([
      guildOwnerId(env, transport),
      usageReport(now),
    ], { concurrency: "unbounded" });

    yield* queueDirectMessage({ ...env, JOBS: jobsQueue }, { jobId, userId, fallbackChannelId: null }, { content, allowed_mentions: { parse: [] } }, now);
  });
}

export const handleAgentUsageCommand = (input: CommandInput, context: CommandContext): Effect.Effect<Response, D1Failed, AgentUsageStore> =>
  Effect.flatMap(guildOwnerId(context.env, context.transport), ownerId =>
    input.actorId === ownerId ? Effect.map(usageReport(context.now), commandReply) : Effect.succeed(commandReply("Only the guild owner can read this report.")));
