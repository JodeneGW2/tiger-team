import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { DiscordFetch } from "@tiger/core/discord";
import type { D1PreparedStatement } from "@tiger/core/d1-types";
import { guardDiscordFetch } from "./discord-guard.ts";
import { D1Failed } from "./stores/d1.ts";
import {
  OperationJournalStore,
  type JournalEntry,
  type JournalFenced,
  type JournalKey,
  type JournalState,
  type JournalWriter,
} from "./stores/operation-journal-store.ts";

export class FencedWrite extends Error {
  constructor() {
    super("Another attempt took over this change. Nothing more was changed here.");
  }
}

export function auditReason(id: string): string {
  return `Tiger Team operation ${id}`;
}

export function refusedByDiscord(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408;
}

const mapJournalFailure = (error: D1Failed | JournalFenced): D1Failed =>
  Predicate.isTagged(error, "JournalFenced")
    ? new D1Failed({ operation: error.operation, cause: new FencedWrite() })
    : error;

export function writerHolds(writer: JournalWriter): Effect.Effect<boolean, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.writerHolds(writer));
}

export function fencedTransport<R>(writer: JournalWriter, transport: DiscordFetch<R>): DiscordFetch<R | OperationJournalStore> {
  return guardDiscordFetch(transport, () =>
    Effect.flatMap(writerHolds(writer), held =>
      held ? Effect.void : Effect.fail(new D1Failed({ operation: "operation-journal.fencedTransport", cause: new FencedWrite() }))));
}

export function readEntry(key: JournalKey): Effect.Effect<JournalEntry | null, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.readEntry(key));
}

export function prepareEntry(key: JournalKey, input: { readonly snapshot: string; readonly writer: JournalWriter; readonly now: string }): Effect.Effect<void, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.prepareEntry(key, input)).pipe(Effect.mapError(mapJournalFailure));
}

export function takeEntry(key: JournalKey, input: { readonly from: { readonly state: JournalState; readonly fence: string | null }; readonly to: "prepared" | "sending"; readonly snapshot?: string | undefined; readonly writer: JournalWriter; readonly now: string }): Effect.Effect<void, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.takeEntry(key, input)).pipe(Effect.mapError(mapJournalFailure));
}

export function beginSending(key: JournalKey, input: { readonly writer: JournalWriter; readonly now: string }): Effect.Effect<void, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.beginSending(key, input)).pipe(Effect.mapError(mapJournalFailure));
}

export function completeEntry(key: JournalKey, input: { readonly snapshot: string; readonly fence: string; readonly now: string; readonly with?: readonly D1PreparedStatement[] }): Effect.Effect<void, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.completeEntry(key, input)).pipe(Effect.mapError(mapJournalFailure));
}

export function reopenEntry(key: JournalKey, input: { readonly fence: string; readonly now: string }): Effect.Effect<void, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.reopenEntry(key, input));
}

export function closeEntry(key: JournalKey, input: { readonly state: "failed" | "uncertain"; readonly fence: string; readonly now: string }): Effect.Effect<void, D1Failed, OperationJournalStore> {
  return Effect.flatMap(OperationJournalStore, store => store.closeEntry(key, input));
}
