import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import { prepareCancelRequestStatement, prepareMarkCancelEditDoneStatement } from "./request-store.ts";

export interface CancelledRequest {
  readonly message_id: string;
  readonly channel_id: string;
  readonly reply_id: string | null;
  readonly cancelled_by: string;
}

export interface AdminCardJob {
  readonly state: string;
  readonly result_ref: string | null;
}

export interface CancelTarget {
  readonly requester_id: string;
  readonly state: string;
}

const LIST_PENDING_EDITS_SQL = "SELECT message_id, channel_id, reply_id, cancelled_by FROM bot_requests WHERE state = 'cancelled' AND cancel_edit_done = 0 AND (? IS NULL OR message_id = ?) LIMIT 25";

const READ_ADMIN_CARD_JOB_SQL = "SELECT state, result_ref FROM jobs WHERE id = ?";

const READ_REQUEST_SQL = "SELECT requester_id, state FROM bot_requests WHERE message_id = ?";

const IS_ACTIVE_GM_SQL = "SELECT id FROM members WHERE id = ? AND left_at IS NULL AND rank = 'gm'";

export class RequestCancelStore extends Context.Service<RequestCancelStore, {
  readonly listPendingEdits: (id: string | null) => Effect.Effect<readonly CancelledRequest[], D1Failed>;
  readonly readAdminCardJob: (messageId: string) => Effect.Effect<AdminCardJob | null, D1Failed>;
  readonly markEditDone: (messageId: string) => Effect.Effect<void, D1Failed>;
  readonly readRequest: (id: string) => Effect.Effect<CancelTarget | null, D1Failed>;
  readonly isActiveGm: (actor: string) => Effect.Effect<boolean, D1Failed>;
  readonly cancel: (id: string, actor: string, now: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/RequestCancelStore") {
  static layer(db: D1Database): Layer.Layer<RequestCancelStore> {
    return Layer.succeed(RequestCancelStore, RequestCancelStore.of({
      listPendingEdits: id => tryD1("request-cancel.listPendingEdits", async () =>
        (await db.prepare(LIST_PENDING_EDITS_SQL).bind(id, id).all<CancelledRequest>()).results),

      readAdminCardJob: messageId => tryD1("request-cancel.readAdminCardJob", () =>
        db.prepare(READ_ADMIN_CARD_JOB_SQL).bind(`discord-admin-card:${messageId}`).first<AdminCardJob>()),

      markEditDone: messageId => Effect.asVoid(tryD1("request-cancel.markEditDone", () =>
        prepareMarkCancelEditDoneStatement(db, messageId).run())),

      readRequest: id => tryD1("request-cancel.readRequest", () =>
        db.prepare(READ_REQUEST_SQL).bind(id).first<CancelTarget>()),

      isActiveGm: actor => tryD1("request-cancel.isActiveGm", async () =>
        await db.prepare(IS_ACTIVE_GM_SQL).bind(actor).first() !== null),

      cancel: (id, actor, now) => tryD1("request-cancel.cancel", async () =>
        (await prepareCancelRequestStatement(db, id, actor, now).run()).meta.changes !== 0),
    }));
  }
}
