import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { D1Failed, tryD1 } from "./d1.ts";

class DeliveryBatchRequired extends Data.TaggedError("DeliveryBatchRequired")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const READ_PROGRESS_ID_SQL = "SELECT progress_id AS id FROM bot_runs WHERE run_id = ?";

const READ_SLOT_ID_SQL = "SELECT message_id AS id FROM bot_run_posts WHERE run_id = ? AND slot = ?";

const HAS_STARTED_SQL = "SELECT 1 FROM bot_run_posts WHERE run_id = ? AND slot = ?";

const RECORD_STARTED_SQL = "INSERT OR IGNORE INTO bot_run_posts (run_id, slot, started_at) VALUES (?, ?, ?)";

const UPSERT_POST_SQL = `INSERT INTO bot_run_posts (run_id, slot, message_id, started_at)
    SELECT ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM bot_runs WHERE run_id = ? AND lease_owner = ? AND state = 'running')
    ON CONFLICT(run_id, slot) DO UPDATE SET message_id = excluded.message_id`;

const UPDATE_PROGRESS_ID_SQL = "UPDATE bot_runs SET progress_id = ? WHERE run_id = ? AND state != 'done' AND (? IS NULL OR (lease_owner = ? AND state = 'running'))";

export class DeliveryStore extends Context.Service<DeliveryStore, {
  readonly readSavedId: (run: string, slot: number) => Effect.Effect<string | null, D1Failed>;
  readonly hasStarted: (run: string, slot: number) => Effect.Effect<boolean, D1Failed>;
  readonly recordStarted: (run: string, slot: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly recordPosted: (run: string, slot: number, id: string, now: string, owner: string | null) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/DeliveryStore") {
  static layer(db: D1Database): Layer.Layer<DeliveryStore> {
    return Layer.succeed(DeliveryStore, DeliveryStore.of({
      readSavedId: (run, slot) => tryD1("delivery.readSavedId", async () => {
        const row = slot === 0
          ? await db.prepare(READ_PROGRESS_ID_SQL).bind(run).first<{ readonly id: string | null }>()
          : await db.prepare(READ_SLOT_ID_SQL).bind(run, slot).first<{ readonly id: string | null }>();

        return row?.id ?? null;
      }),

      hasStarted: (run, slot) => tryD1("delivery.hasStarted", async () =>
        await db.prepare(HAS_STARTED_SQL).bind(run, slot).first() !== null),

      recordStarted: (run, slot, now) => Effect.asVoid(tryD1("delivery.recordStarted", () =>
        db.prepare(RECORD_STARTED_SQL).bind(run, slot, now).run())),

      recordPosted: (run, slot, id, now, owner) => tryD1("delivery.recordPosted", async () => {
        const row = db.prepare(UPSERT_POST_SQL).bind(run, slot, id, now, owner, run, owner);

        if (slot !== 0) {
          return (await row.run()).meta.changes === 1 ? "done" as const : "refused" as const;
        }

        if (db.batch === undefined) return "batch_required" as const;
        const [written] = await db.batch([row, db.prepare(UPDATE_PROGRESS_ID_SQL).bind(id, run, owner, owner)]);

        return written?.meta.changes === 1 ? "done" as const : "refused" as const;
      }).pipe(Effect.flatMap(outcome => outcome === "batch_required"
        ? Effect.fail(new D1Failed({
          operation: "delivery.recordPosted",
          cause: new DeliveryBatchRequired({
            operation: "delivery.recordPosted",
            reason: "D1 batch is required for the delivery journal",
          }),
        }))
        : Effect.succeed(outcome === "done"))),
    }));
  }
}
