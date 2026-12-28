import { bullets, section } from "./discord-format.ts";
import { Temporal } from "@js-temporal/polyfill";
import { firstIncomplete, questions, type QuestionKey } from "@tiger/core/application";
import type { DiscordMessagePayload } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { FunnelStore, FunnelStoreError } from "./stores/funnel-store.ts";
import { JobsStore } from "./stores/jobs-store.ts";

export type FunnelServices = FunnelStore | JobsStore;

const mapFunnelError = (error: D1Failed): D1Failed =>
  error.cause instanceof FunnelStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

export interface FunnelReportEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_LOG_CHANNEL_ID?: string | undefined;
}

export const FUNNEL_REPORT_KEY = "funnel_report";

const REPORT_HOUR_UTC = 16;

const REPORT_EVERY_DAYS = 7;

const WINDOW_DAYS = 7;

const SYSTEM_ACTOR = { member_id: "funnel-report" } as const;

const QUESTION_NAMES: Readonly<Partial<Record<QuestionKey, string>>> = {
  position: "position", age: "age", schedule: "schedule", timezone: "time zone", availability: "availability", teams: "two teams", class: "class", role: "role", character: "character",
  history: "raid history", followup: "follow-up", experience: "experience", capability: "capability", preparation: "preparation", conduct: "conduct", loot: "loot", feedback: "feedback", source: "found us",
};

interface FunnelCounts {
  readonly started: number;
  readonly submitted: number;
  readonly accepted: number;
  readonly declined: number;
  readonly withdrawn: number;
}

interface DropOff {
  readonly question: number;
  readonly window: number;
  readonly total: number;
}

interface FunnelFacts {
  readonly window: FunnelCounts;
  readonly total: FunnelCounts;
  readonly dropOff: readonly DropOff[];
  readonly medianMinutes: { readonly window: number | null; readonly total: number | null; readonly windowCount: number; readonly totalCount: number };
}

const decodeState = Schema.decodeUnknownSync(Schema.Struct({ next_at: Schema.String }));

const decodeAnswers = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

function at(time: string): number {
  return Date.parse(time);
}

function minutesBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 60_000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[middle] ?? 0 : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;

  return Math.round(value);
}

export function reportTimeAfter(from: string, days: number): string {
  const day = Temporal.Instant.from(from).toZonedDateTimeISO("UTC").toPlainDate().add({ days });

  return day.toZonedDateTime({ timeZone: "UTC", plainTime: { hour: REPORT_HOUR_UTC } }).toInstant().toString();
}

export const readFunnelFacts = (now: string): Effect.Effect<FunnelFacts, D1Failed, FunnelStore> =>
  Effect.gen(function* () {
    const funnel = yield* FunnelStore;
    const since = Temporal.Instant.from(now).subtract({ hours: 24 * WINDOW_DAYS }).toString();
    const inWindow = (time: string | null) => time !== null && at(time) >= at(since);

    const drafts = yield* funnel.readDrafts().pipe(Effect.mapError(mapFunnelError));
    const records = yield* funnel.recordApplications(now).pipe(Effect.mapError(mapFunnelError));

    const counts = (filter: (time: string | null) => boolean, draftsStarted: number): FunnelCounts => ({
      started: draftsStarted + records.filter(record => filter(record.started_at ?? record.submitted_at)).length,
      submitted: records.filter(record => filter(record.submitted_at)).length,
      accepted: records.filter(record => record.outcome === "accepted" && filter(record.decided_at)).length,
      declined: records.filter(record => record.outcome === "declined" && filter(record.decided_at)).length,
      withdrawn: records.filter(record => record.outcome === "withdrawn" && filter(record.decided_at)).length,
    });

    const abandoned = drafts.filter(draft => at(draft.expires_at) <= at(now));
    const dropOff = new Map<number, { window: number; total: number }>();

    for (const draft of abandoned) {
      let answers: Readonly<Record<string, string>> = {};

      try {
        answers = decodeAnswers(JSON.parse(draft.answers));
      } catch {
        answers = {};
      }

      const question = firstIncomplete(answers, draft.followup !== null);
      const entry = dropOff.get(question) ?? { window: 0, total: 0 };

      entry.total += 1;

      if (inWindow(draft.created_at)) entry.window += 1;
      dropOff.set(question, entry);
    }

    const windowMinutes = records.flatMap(record => record.started_at !== null && inWindow(record.submitted_at) ? [minutesBetween(record.started_at, record.submitted_at)] : []);
    const totalMinutes = records.flatMap(record => record.started_at !== null ? [minutesBetween(record.started_at, record.submitted_at)] : []);

    return {
      window: counts(inWindow, drafts.filter(draft => inWindow(draft.created_at)).length),
      total: counts(() => true, drafts.length),
      dropOff: [...dropOff.entries()].map(([question, entry]) => ({ question, ...entry })).sort((a, b) => b.window - a.window || b.total - a.total || a.question - b.question),
      medianMinutes: { window: median(windowMinutes), total: median(totalMinutes), windowCount: windowMinutes.length, totalCount: totalMinutes.length },
    };
  });

function questionName(number: number): string {
  const question = questions.find(entry => entry.number === number);

  return question === undefined ? "review" : QUESTION_NAMES[question.key] ?? question.key;
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;
}

export function funnelMessage(facts: FunnelFacts): DiscordMessagePayload {
  const pair = (window: number, total: number) => `${window} (${total})`;
  const { window: w, total: t } = facts;
  const dropOff = facts.dropOff.slice(0, 3).map(entry => `Q${entry.question} (${questionName(entry.question)}): ${pair(entry.window, entry.total)}`);

  const decisions = ([
    ["Accepted", w.accepted, t.accepted],
    ["Declined", w.declined, t.declined],
    ["Withdrawn", w.withdrawn, t.withdrawn],
  ] as const).flatMap(([label, window, total]) => total === 0 ? [] : [`${label} ${pair(window, total)}`]);

  const summary = section("Application funnel", [
    `Last ${WINDOW_DAYS} days (since launch)`,
    `Started ${pair(w.started, t.started)}`,
    `Submitted ${pair(w.submitted, t.submitted)}`,
    `Completion rate ${percent(w.submitted, w.started)} (${percent(t.submitted, t.started)})`,
    `Median time: ${facts.medianMinutes.window === null ? "no submissions" : `${facts.medianMinutes.window} min over ${facts.medianMinutes.windowCount}`} (${facts.medianMinutes.total === null ? "none timed" : `${facts.medianMinutes.total} min over ${facts.medianMinutes.totalCount}`})`,
  ]);

  const report = [
    summary,
    ...decisions.length === 0 ? [] : [section("Decisions", decisions)],
    ...dropOff.length === 0 ? [] : [section("Where people stopped", bullets(dropOff))],
  ];

  return { content: report.join("\n\n"), allowed_mentions: { parse: [] } };
}

const readState = (): Effect.Effect<string | null, D1Failed, FunnelStore> =>
  Effect.flatMap(FunnelStore, store => store.readState(FUNNEL_REPORT_KEY)).pipe(
    Effect.mapError(mapFunnelError),
    Effect.map(value => {
      if (value === null) return null;

      try {
        return decodeState(JSON.parse(value)).next_at;
      } catch {
        return null;
      }
    }),
  );

const reportPayload = (channelId: string, now: string): Effect.Effect<string, D1Failed, FunnelStore> =>
  readFunnelFacts(now).pipe(
    Effect.map(facts => JSON.stringify({ channel_id: channelId, message: funnelMessage(facts) })),
  );

export const postFunnelReport = (
  env: FunnelReportEnv,
  now: string,
  jobId: string,
): Effect.Effect<string | null, D1Failed, FunnelServices> => {
  const channelId = env.DISCORD_BOT_LOG_CHANNEL_ID;

  if (channelId === undefined || channelId.length === 0) return Effect.succeed(null);

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const payload = yield* reportPayload(channelId, now);

    const created = yield* jobs.create(SYSTEM_ACTOR, {
      id: jobId,
      job_key: jobId,
      kind: "raid_command_post",
      payload,
      now,
    });

    if (created.created) yield* tryD1("funnel.sendJob", () => env.JOBS.send({ id: created.job.id }));

    return created.job.id;
  });
};

export const runFunnelReport = (
  env: FunnelReportEnv,
  now: string,
): Effect.Effect<string | null, D1Failed, FunnelStore> => {
  const channelId = env.DISCORD_BOT_LOG_CHANNEL_ID;

  if (!channelId) return Effect.succeed(null);

  return Effect.gen(function* () {
    const funnel = yield* FunnelStore;
    const stored = yield* readState();

    if (stored === null) {
      yield* funnel.seedState(FUNNEL_REPORT_KEY, JSON.stringify({ next_at: reportTimeAfter(now, REPORT_EVERY_DAYS) }), now).pipe(Effect.mapError(mapFunnelError));

      return null;
    }

    if (at(now) < at(stored)) return null;
    let following = reportTimeAfter(stored, REPORT_EVERY_DAYS);

    while (at(following) <= at(now)) following = reportTimeAfter(following, REPORT_EVERY_DAYS);

    yield* funnel.assertBatch().pipe(Effect.mapError(mapFunnelError));

    const jobId = `funnel-report:${stored}`;
    const payload = yield* reportPayload(channelId, now);

    const committed = yield* funnel.commitScheduledReport({
      key: FUNNEL_REPORT_KEY,
      stored,
      following,
      jobId,
      payload,
      now,
    }).pipe(Effect.mapError(mapFunnelError));

    if (!committed) return null;
    yield* tryD1("funnel.sendJob", () => env.JOBS.send({ id: jobId }));

    return jobId;
  });
};
