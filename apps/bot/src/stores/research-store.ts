import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { tryD1, type D1Failed } from "./d1.ts";
import { prepareAdoptForwardReferenceStatement } from "./request-store.ts";

const webSearchReceiptRowSchema = Schema.Struct({
  result: Schema.NullOr(Schema.String),
});

const decodeWebSearchReceiptRow = Schema.decodeUnknownSync(webSearchReceiptRowSchema);

export type WebSearchReceiptRow = typeof webSearchReceiptRowSchema.Type;

export interface ReserveWebSearchInput {
  readonly requestId: string;
  readonly scope: string;
  readonly requesterId: string;
  readonly now: string;
  readonly paid: 0 | 1;
  readonly cachedJson: string | null;
}

export interface ReserveGifProviderCallInput {
  readonly messageId: string;
  readonly provider: string;
  readonly now: string;
  readonly since: string;
  readonly hourlyLimit: number;
}

const READ_WEB_SEARCH_RECEIPT_SQL = "SELECT result FROM web_search_requests WHERE request_id = ? AND scope = ?";

const RESERVE_WEB_SEARCH_SQL = "INSERT OR IGNORE INTO web_search_requests(request_id, scope, requester_id, created_at, paid, result) VALUES (?, ?, ?, ?, ?, ?)";

const SAVE_WEB_SEARCH_RESULT_SQL = "UPDATE web_search_requests SET result = ? WHERE request_id = ? AND scope = ?";

const READ_COMPLETED_WEB_SEARCH_SQL = "SELECT result FROM web_search_requests WHERE request_id = ? AND result IS NOT NULL";

const PRUNE_GIF_PROVIDER_CALLS_SQL = "DELETE FROM gif_provider_calls WHERE called_at <= ?";

const RESERVE_GIF_PROVIDER_CALL_SQL = `INSERT OR IGNORE INTO gif_provider_calls (message_id, provider, called_at)
    SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM gif_provider_calls WHERE provider = ? AND called_at > ?) < ?`;

export class ResearchStore extends Context.Service<ResearchStore, {
  readonly readWebSearchReceipt: (requestId: string, scope: string) => Effect.Effect<WebSearchReceiptRow | null, D1Failed>;
  readonly reserveWebSearch: (input: ReserveWebSearchInput) => Effect.Effect<boolean, D1Failed>;
  readonly saveWebSearchResult: (resultJson: string, requestId: string, scope: string) => Effect.Effect<void, D1Failed>;
  readonly readCompletedWebSearch: (requestId: string) => Effect.Effect<string | null, D1Failed>;
  readonly adoptForwardReference: (referenceId: string, messageId: string, requesterId: string) => Effect.Effect<void, D1Failed>;
  readonly pruneGifProviderCalls: (cutoff: string) => Effect.Effect<void, D1Failed>;
  readonly reserveGifProviderCall: (input: ReserveGifProviderCallInput) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/ResearchStore") {
  static layer(db: D1Database): Layer.Layer<ResearchStore> {
    return Layer.succeed(ResearchStore, ResearchStore.of({
      readWebSearchReceipt: (requestId, scope) => tryD1("research.readWebSearchReceipt", async () => {
        const row = await db.prepare(READ_WEB_SEARCH_RECEIPT_SQL).bind(requestId, scope).first();

        return row === null ? null : decodeWebSearchReceiptRow(row);
      }),

      reserveWebSearch: input => tryD1("research.reserveWebSearch", async () => {
        const result = await db.prepare(RESERVE_WEB_SEARCH_SQL)
          .bind(input.requestId, input.scope, input.requesterId, input.now, input.paid, input.cachedJson).run();

        return result.meta.changes === 1;
      }),

      saveWebSearchResult: (resultJson, requestId, scope) => Effect.asVoid(tryD1("research.saveWebSearchResult", () =>
        db.prepare(SAVE_WEB_SEARCH_RESULT_SQL).bind(resultJson, requestId, scope).run())),

      readCompletedWebSearch: requestId => tryD1("research.readCompletedWebSearch", async () => {
        const row = await db.prepare(READ_COMPLETED_WEB_SEARCH_SQL)
          .bind(requestId).first<{ readonly result: string }>();

        return row?.result ?? null;
      }),

      adoptForwardReference: (referenceId, messageId, requesterId) => Effect.asVoid(tryD1("research.adoptForwardReference", () =>
        prepareAdoptForwardReferenceStatement(db, referenceId, messageId, requesterId).run())),

      pruneGifProviderCalls: cutoff => Effect.asVoid(tryD1("research.pruneGifProviderCalls", () =>
        db.prepare(PRUNE_GIF_PROVIDER_CALLS_SQL).bind(cutoff).run())),

      reserveGifProviderCall: input => tryD1("research.reserveGifProviderCall", async () => {
        const result = await db.prepare(RESERVE_GIF_PROVIDER_CALL_SQL)
          .bind(input.messageId, input.provider, input.now, input.provider, input.since, input.hourlyLimit).run();

        return result.meta.changes === 1;
      }),
    }));
  }
}
