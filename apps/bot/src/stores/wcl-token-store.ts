import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface StoredWclToken {
  readonly token: string;
  readonly expiresAt: number;
}

const READ_VALID_SQL = "SELECT token, expires_at FROM wcl_token WHERE id = 1 AND expires_at > ?";

const SAVE_SQL = `INSERT INTO wcl_token (id, token, expires_at) VALUES (1, ?, ?)
  ON CONFLICT(id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
  WHERE excluded.expires_at >= wcl_token.expires_at`;

const CLEAR_IF_MATCHES_SQL = "DELETE FROM wcl_token WHERE id = 1 AND token = ?";

export class WclTokenStore extends Context.Service<WclTokenStore, {
  readonly readValid: (nowMs: number) => Effect.Effect<StoredWclToken | null, D1Failed>;
  readonly save: (token: string, expiresAtMs: number) => Effect.Effect<void, D1Failed>;
  readonly clearIfMatches: (token: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/WclTokenStore") {
  static layer(db: D1Database): Layer.Layer<WclTokenStore> {
    return Layer.succeed(WclTokenStore, WclTokenStore.of({
      readValid: nowMs => tryD1("wcl-token.readValid", async () => {
        const row = await db.prepare(READ_VALID_SQL).bind(nowMs).first<{ readonly token: string; readonly expires_at: number }>();

        return row === null ? null : { token: row.token, expiresAt: row.expires_at };
      }),

      save: (token, expiresAtMs) => Effect.asVoid(tryD1("wcl-token.save", () =>
        db.prepare(SAVE_SQL).bind(token, expiresAtMs).run())),

      clearIfMatches: token => Effect.asVoid(tryD1("wcl-token.clearIfMatches", () =>
        db.prepare(CLEAR_IF_MATCHES_SQL).bind(token).run())),
    }));
  }
}
