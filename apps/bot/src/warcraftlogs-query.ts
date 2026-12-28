import { Hex } from "effect/encoding";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { chatTool, type ChatAccess } from "./capabilities/chat-tool.ts";
import type { Operation } from "./capabilities/contract.ts";
import type { Call } from "./capabilities/tool-call.ts";
import {
  WCL_QUERY_CALLS, WclQuery, wclQueryAction,
  type Asked, type QueryJobs, type QueryReceipt, type Redaction, type ReportGuard, type Reservation, type WclQueryLimit,
} from "./capabilities/warcraftlogs-query.ts";
import type { WclJson } from "./warcraftlogs-client.ts";
import { hasUnknownPlayer, redactNames } from "./warcraftlogs-names.ts";
import { queryTokens, scanQuery } from "./warcraftlogs-query-scan.ts";
import { LogBudgetStore } from "./stores/log-budget-store.ts";
import type { BotOperation } from "./operation-layer.ts";
import { failureRead, type WclRuntime } from "./warcraftlogs-reads.ts";

const redaction: Redaction = { hide: redactNames, hasUnknown: hasUnknownPlayer };

const hex = async (text: string): Promise<string> => Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

const storedReceiptSchema = Schema.Struct({
  call_id: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.String),
});

type StoredReceipt = typeof storedReceiptSchema.Type;

const decodeStoredReceipt = Schema.decodeUnknownSync(storedReceiptSchema);

const decodeCachedReply = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

function toQueryReceipt(row: StoredReceipt): QueryReceipt {
  if (row.result === null) return { kind: "pending", callId: row.call_id };

  return { kind: "done", callId: row.call_id, reply: decodeCachedReply(JSON.parse(row.result)) };
}

function memoryReceipts(maxQueries: number): QueryJobs["reserve"] {
  const seen = new Map<string, QueryReceipt>();

  return (key, callId) => Effect.sync((): Reservation => {
    const prior = seen.get(key);

    if (prior !== undefined) return { kind: "repeat", prior };

    if (seen.size >= maxQueries) return { kind: "full" };
    seen.set(key, { kind: "pending", callId });

    return {
      kind: "free",
      save: ({ reply }) => Effect.sync(() => {
        seen.set(key, { kind: "done", callId, reply });
      }),
      release: () => Effect.sync(() => {
        seen.delete(key);
      }),
    };
  });
}

function d1Receipts(rt: Pick<WclRuntime, "nowMs">, runId: string, maxQueries: number): QueryJobs["reserve"] {
  return (text, callId) => Effect.gen(function*() {
    const store = yield* LogBudgetStore;
    const key = yield* Effect.promise(() => hex(text));

    const reserved = yield* store.reserveQueryCall({
      requestId: runId,
      queryKey: key,
      callId,
      now: new Date(rt.nowMs).toISOString(),
      maxQueries,
    });

    if (!reserved) {
      const prior = yield* store.readQueryCall(runId, key);

      return prior === null ? { kind: "full" } : { kind: "repeat", prior: toQueryReceipt(decodeStoredReceipt(prior)) };
    }

    return {
      kind: "free",
      save: ({ text: result }) => Effect.flatMap(LogBudgetStore, budget => budget.saveQueryCallResult(runId, key, result)),
      release: () => Effect.flatMap(LogBudgetStore, budget => budget.releaseQueryCall(runId, key)),
    };
  });
}

function queryJobs<R extends BotOperation>(
  rt: WclRuntime<R>,
  guard: ReportGuard | undefined,
  reserve: QueryJobs["reserve"],
): Omit<QueryJobs, "callId"> {
  const { client } = rt;

  const ask = (text: string, variables: Readonly<Record<string, WclJson>>): Operation<Asked> => {
    if (client === null) return Effect.succeed({ ok: false, refusal: failureRead("disabled", null) });

    return Effect.map(client.query(text, variables), read => {
      if (read.ok) return { ok: true, data: read.value.data, errors: read.value.errors };

      return { ok: false, refusal: failureRead(read.reason, read.retryAfterSeconds) };
    });
  };

  const reports: QueryJobs["reports"] = (query, variables) => {
    if (guard === undefined) return Effect.succeed({ ok: true, access: null });

    return Effect.gen(function* () {
      const scanned = scanQuery(query, variables);

      if (!scanned.ok) return { ok: false as const, message: scanned.message };

      if (scanned.codes.length === 0) return { ok: true as const, access: null };
      const access = yield* guard(scanned.codes);

      if (!access.ok) return { ok: false as const, message: access.message };

      return { ok: true as const, access: { names: access.names, reload: access.reload } };
    });
  };

  return {
    configured: client !== null,
    reports,
    tokens: queryTokens,
    reserve,
    ask,
    redaction,
  };
}

export function wclQueryServices<R extends BotOperation>(
  rt: WclRuntime<R>,
  guard: ReportGuard | undefined,
  runId: string,
  maxQueries: WclQueryLimit,
  call: Call,
): Context.Context<WclQuery> {
  return Context.make(WclQuery, { ...queryJobs(rt, guard, d1Receipts(rt, runId, maxQueries)), callId: call?.id ?? null });
}

export function wclQueryTool<R extends BotOperation>(
  rt: WclRuntime<R>,
  guard?: ReportGuard,
  runId?: string,
  maxQueries: WclQueryLimit = WCL_QUERY_CALLS,
  authorize?: ChatAccess,
) {
  const jobs = queryJobs(rt, guard, runId === undefined ? memoryReceipts(maxQueries) : d1Receipts(rt, runId, maxQueries));

  return chatTool(
    wclQueryAction(maxQueries),
    call => Context.make(WclQuery, { ...jobs, callId: call?.id ?? null }),
    authorize,
  );
}
