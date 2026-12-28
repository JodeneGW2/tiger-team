import { Temporal } from "@js-temporal/polyfill";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { nonNegativeInt } from "@tiger/core/schema";
import { D1Failed, tryD1, tryD1Sync } from "./stores/d1.ts";
import { EventSeriesStore, type EventSeriesRow, type StoppedEventSeriesRow } from "./stores/event-series-store.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { eventCreateSeriesId, eventCreateSeriesOccurrenceId as occurrenceId } from "./capabilities/event-create.ts";
import { decodeEventInput, weeklyOccurrence, type EventChange, type EventInput } from "./events-domain.ts";
import type { EventNamespace } from "./events-object.ts";

const SERIES_HORIZON_MS = 7 * 86_400_000;

const SERIES_PASS_LIMIT = 8;

const CANCEL_PASS_LIMIT = 16;

export class SeriesCancellationPending extends Error {
  constructor() {
    super("The weekly raid stopped. Maintenance will finish checking the remaining weeks.");
  }
}

const decodeProgress = Schema.decodeUnknownSync(Schema.Struct({
  next: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  retry: Schema.Array(nonNegativeInt),
}));

type SeriesProgress = (step: "creating" | "saved" | "reading", id: string) => void;

const advanceSeries = (
  objects: EventNamespace,
  row: EventSeriesRow,
  now: string,
  progress?: SeriesProgress,
): Effect.Effect<void, D1Failed, EventSeriesStore> => {
  if (row.status !== "active") return Effect.void;

  return Effect.gen(function* () {
    const store = yield* EventSeriesStore;

    const input = yield* tryD1Sync("event-series.decodeInput", () => decodeEventInput(JSON.parse(row.input_json)));

    for (let index = row.next_index; index < row.next_index + SERIES_PASS_LIMIT; index++) {
      const occurrence = weeklyOccurrence(input, index);
      const localDate = Temporal.Instant.from(occurrence.startsAt).toZonedDateTimeISO(input.timeZone).toPlainDate().toString();

      if (row.until_date !== null && localDate > row.until_date) {
        yield* store.markEnded(row.id, now);

        return;
      }

      if (index > 0 && Date.parse(occurrence.startsAt) > Date.parse(now) + SERIES_HORIZON_MS) return;

      if (Date.parse(occurrence.startsAt) > Date.parse(now)) {
        const id = yield* tryD1("event-series.occurrenceId", () => occurrenceId(row.id, index));

        const stub = objects.getByName(id);

        progress?.("creating", id);

        const created = yield* tryD1("event-series.createOccurrence", () => stub.create(id, occurrence, row.creator_id, now, row.id));

        if ("error" in created && created.status !== 410) {
          const existing = created.status === 409
            ? yield* tryD1("event-series.readOccurrence", () => stub.read())
            : null;

          if (existing?.id !== id || existing.seriesId !== row.id || existing.creatorId !== row.creator_id) {
            return yield* Effect.fail(new D1Failed({
              operation: "event-series.createOccurrence",
              cause: new Error(`Series occurrence ${index} was refused: ${created.error}`),
            }));
          }
        }

        if ("event" in created || created.status === 409) progress?.("saved", id);
        const currentStatus = yield* store.readStatus(row.id);

        if (currentStatus === "cancelled") {
          yield* tryD1("event-series.cancelOccurrence", () => stub.transition("cancelled", now));

          return;
        }
      }

      yield* store.advanceNextIndex(index + 1, now, row.id, index);
    }
  });
};

export const startEventSeries = (
  objects: EventNamespace,
  creatorId: string,
  input: EventInput,
  until: string | null,
  key: string,
  now: string,
  progress?: SeriesProgress,
): Effect.Effect<EventChange, D1Failed, EventSeriesStore> =>
  Effect.gen(function* () {
    const id = yield* tryD1("event-series.seriesId", () => eventCreateSeriesId(creatorId, key));

    const canonical = JSON.stringify(decodeEventInput(input));
    const store = yield* EventSeriesStore;

    yield* store.insertIgnore(id, creatorId, canonical, until, now);
    const row = yield* store.readSeries(id);

    if (row === null) {
      return yield* Effect.fail(new D1Failed({ operation: "event-series.readSeries", cause: new Error("The weekly series could not be loaded.") }));
    }

    if (row.creator_id !== creatorId || row.input_json !== canonical || row.until_date !== until) return { error: "This request key was already used for another event.", status: 409 };
    yield* advanceSeries(objects, row, now, progress);

    const firstId = yield* tryD1("event-series.occurrenceId", () => occurrenceId(id, 0));

    if (row.next_index > 0) progress?.("saved", firstId);
    progress?.("reading", firstId);

    const first = yield* tryD1("event-series.readFirst", () => objects.getByName(firstId).read());

    return first === null ? { error: "Event not found.", status: 404 } : { event: first };
  });

async function cancelWeek(objects: EventNamespace, row: StoppedEventSeriesRow, index: number): Promise<void> {
  const stub = objects.getByName(await occurrenceId(row.id, index));
  const event = await stub.read();

  if (event === null || event.seriesId !== row.id || event.status === "draft" || Date.parse(event.endsAt) <= Date.parse(row.updated_at)) return;

  const result = await stub.transition("cancelled", row.updated_at);

  if ("error" in result && result.status !== 410 && result.status !== 404) throw new Error(result.error);
}

const finishCancellation = (
  objects: EventNamespace,
  row: StoppedEventSeriesRow,
  now: string,
): Effect.Effect<boolean, D1Failed, EventSeriesStore> =>
  Effect.gen(function* () {
    const store = yield* EventSeriesStore;
    const rawProgress = row.cancel_progress;

    const decoded = rawProgress === null
      ? null
      : yield* tryD1Sync("event-series.decodeProgress", () => decodeProgress(JSON.parse(rawProgress)));

    const progress = { next: decoded?.next ?? row.next_index, retry: decoded === null ? [] : [...decoded.retry] };

    const batch: number[] = [];

    while (progress.next >= 0 && batch.length < CANCEL_PASS_LIMIT) batch.push(progress.next--);
    batch.push(...progress.retry.splice(0, CANCEL_PASS_LIMIT - batch.length));
    let failure: D1Failed | undefined;

    for (const index of batch) {
      const outcome = yield* tryD1("event-series.cancelWeek", () => cancelWeek(objects, row, index)).pipe(
        Effect.as<D1Failed | null>(null),
        Effect.catch(error => error.cause instanceof LeaseLost ? Effect.fail(error) : Effect.succeed(error)),
      );

      if (outcome !== null) {
        progress.retry.push(index);
        failure ??= outcome;
      }
    }

    const done = progress.next < 0 && progress.retry.length === 0;

    const saved = yield* store.saveCancellationProgress(
      done ? null : JSON.stringify(progress),
      done ? null : Date.parse(now),
      row.id,
      row.cancel_progress,
      row.cancel_due_at,
    );

    if (failure !== undefined) return yield* Effect.fail(failure);

    return done && saved;
  });

export const runEventSeriesMaintenance = (
  objects: EventNamespace,
  now: string,
): Effect.Effect<void, D1Failed, EventSeriesStore> =>
  Effect.gen(function* () {
    const store = yield* EventSeriesStore;
    const due = yield* store.listDueCancellations(Date.parse(now));

    for (const row of due) {
      yield* finishCancellation(objects, row, now).pipe(
        Effect.catch(() => Effect.gen(function* () {
          yield* store.deferCancellation(Date.parse(now) + 60_000, row.id, row.cancel_due_at);
          console.warn(JSON.stringify({ event: "event_series", outcome: "cancel_retry_pending", seriesId: row.id }));
        })),
      );
    }

    const rows = yield* store.listActive();

    for (const row of rows) {
      yield* advanceSeries(objects, row, now).pipe(
        Effect.catch(() => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "event_series", outcome: "retry_pending", seriesId: row.id }));
        })),
      );
    }
  });

export const cancelEventSeries = (
  objects: EventNamespace,
  seriesId: string,
  now: string,
): Effect.Effect<void, D1Failed, EventSeriesStore> =>
  Effect.gen(function* () {
    const store = yield* EventSeriesStore;

    yield* store.markCancelled(now, Date.parse(now), seriesId);
    const row = yield* store.readCancelled(seriesId);

    if (row === null) {
      return yield* Effect.fail(new D1Failed({ operation: "event-series.readCancelled", cause: new Error("The weekly series could not be found.") }));
    }

    if (row.cancel_due_at !== null && !(yield* finishCancellation(objects, row, now))) {
      return yield* Effect.fail(new D1Failed({ operation: "event-series.cancel", cause: new SeriesCancellationPending() }));
    }
  });
