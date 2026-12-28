import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Effect from "effect/Effect";
import { BotLogStore, type OpenBotLogRow } from "./stores/bot-log-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import { failureCode } from "./background-failures.ts";

export interface BotLogEnv {
  readonly JOBS?: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_LOG_CHANNEL_ID?: string;
}

const SLOT_MS = 300_000;

const MESSAGE_LIMIT = 1_900;

const KEEP_MS = 7 * 86_400_000;

const AWAY_LOG_RECOVERY_LIMIT = 50;

const FALLBACK_CALLS_WORTH_A_LINE = 10;

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function plainName(text: string): string {
  return text.replace(/\s+/gu, " ").trim().slice(0, 64).replace(/[\\`*_~|<>[\]()]/gu, "\\$&");
}

export const logBotEvent = (
  key: string,
  line: string,
  now: string,
): Effect.Effect<void, never, BotLogStore> =>
  Effect.flatMap(BotLogStore, store => store.insertEvent(key, line, now)).pipe(
    Effect.catch(() => Effect.sync(() => {
      console.warn(JSON.stringify({ event: "bot_log_event_failed", key }));
    })),
  );

export const memberLabel = (id: string): Effect.Effect<string, D1Failed, BotLogStore> =>
  Effect.flatMap(BotLogStore, store => store.readMemberDisplayName(id)).pipe(
    Effect.map(displayName => plainName(displayName ?? "") || id),
  );

export const logName = (id: string): Effect.Effect<string, never, BotLogStore> =>
  memberLabel(id).pipe(
    Effect.map(label => label === id ? `<@${id}>` : label),
    Effect.catch(() => Effect.succeed(`<@${id}>`)),
  );

export function dateRange(from: string, to: string): string {
  const start = Temporal.PlainDate.from(from);
  const end = Temporal.PlainDate.from(to);
  const first = `${MONTHS[start.month - 1]} ${start.day}`;

  if (Temporal.PlainDate.compare(start, end) === 0) return first;

  return `${first}–${end.month === start.month && end.year === start.year ? "" : `${MONTHS[end.month - 1]} `}${end.day}`;
}

export function guildDay(instant: string): string {
  const day = Temporal.Instant.from(instant).toZonedDateTimeISO(GUILD_TIME_ZONE);

  return `${WEEKDAYS[day.dayOfWeek - 1]} ${MONTHS[day.month - 1]} ${day.day}`;
}

function messages(lines: readonly string[]): string[] {
  const out: string[] = [];

  for (const line of lines) {
    const last = out.at(-1);

    if (last !== undefined && last.length + 1 + line.length <= MESSAGE_LIMIT) out[out.length - 1] = `${last}\n${line}`;
    else out.push(line);
  }

  return out;
}

function linesForBatch(rows: readonly OpenBotLogRow[], key: string): string[] {
  const lines: string[] = [];

  for (const row of rows) {
    if (row.batch === key) lines.push(row.line);
  }

  return lines;
}

const logFallbackHours = Effect.fnUntraced(function* (now: string) {
  const store = yield* BotLogStore;
  const rows = yield* store.listFallbackHours(now.slice(0, 13));

  for (const hour of new Set(rows.map(row => row.hour))) {
    const reasons = rows.filter(row => row.hour === hour);
    const total = reasons.reduce((sum, row) => sum + row.calls, 0);
    const detail = reasons.length === 1 ? reasons[0]?.reason : reasons.map(row => `${row.reason} ${row.calls}`).join(", ");

    const line = total < FALLBACK_CALLS_WORTH_A_LINE ? null : `AI trouble: ${total} calls went to the backup model in one hour (${detail}).`;

    yield* store.commitFallbackHour(hour, `ai-fallback:${hour}`, line, now);
  }
});

const recoverAwayLogs = Effect.fnUntraced(function* (now: string) {
  const store = yield* BotLogStore;
  const rows = yield* store.listPendingAwayLogs(AWAY_LOG_RECOVERY_LIMIT);

  for (const row of rows) {
    const label = plainName(row.display_name ?? "") || row.member_id;
    const line = `${label} away ${dateRange(row.from_date, row.to_date)} (${row.reason_class})`;

    yield* store.commitAwayLog(row.action_id, `away:${row.action_id}`, line, now);
  }
});

const prepareOpenBatches = Effect.fnUntraced(function* (channel: string | undefined, now: string) {
  const store = yield* BotLogStore;

  yield* logFallbackHours(now);
  yield* recoverAwayLogs(now);
  yield* store.pruneDelivered(new Date(Date.parse(now) - KEEP_MS).toISOString());

  if (!channel) return null;

  const batch = `bot-log:${Math.floor(Date.parse(now) / SLOT_MS)}`;

  yield* store.assignBatch(batch, now);

  return yield* store.listOpenBatchedEvents();
});

export const runBotLog = (
  env: BotLogEnv,
  now: string,
): Effect.Effect<void, D1Failed, BotLogStore> =>
  Effect.gen(function* () {
    const channel = env.DISCORD_BOT_LOG_CHANNEL_ID;
    const open = yield* prepareOpenBatches(channel, now);

    if (open === null || !channel) return;
    const store = yield* BotLogStore;

    for (const key of new Set(open.map(row => row.batch))) {
      const jobs = messages(linesForBatch(open, key)).map((content, index) => ({
        id: index === 0 ? key : `${key}:${index + 1}`,
        payload: JSON.stringify({ channel_id: channel, message: { content, allowed_mentions: { parse: [] } } }),
      }));

      yield* store.enqueueBatchJobs(jobs, now);

      for (const { id } of jobs) {
        if (env.JOBS === undefined) continue;
        const queue = env.JOBS;

        yield* Effect.tryPromise({ try: () => queue.send({ id }), catch: cause => cause }).pipe(
          Effect.asVoid,
          Effect.catch(error => Effect.sync(() => {
            console.error(JSON.stringify({ event: "bot_log_enqueue", operation: "queue_send", code: failureCode(error) }));
          })),
        );
      }
    }
  });
