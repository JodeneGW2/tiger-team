import { bossKey, parseStoredStrategy, STRATEGY_LIMITS, type BossStrategy } from "@tiger/core/boss-strategy";
import type { D1Database } from "@tiger/core/d1-types";
import { classifyFailure } from "@tiger/core/error";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { D1Failed, tryD1 } from "./d1.ts";
import type { PostOnceFence } from "./post-once-store.ts";
import { latestConfirmedProposalIdSql } from "./raid-store.ts";

export const bossStrategyDraftFence = (strategyId: number): PostOnceFence => ({
  existsSql: "SELECT 1 FROM boss_strategies WHERE id = ? AND status = 'draft'",
  bindings: [strategyId],
  errorMessage: "Boss strategy draft state changed",
});

const SETUP_KEY = "boss_strategy";

const LEGACY_NIGHT = "wednesday";

export const storedContent = (strategy: BossStrategy): string => JSON.stringify({ ...strategy, night: LEGACY_NIGHT });

const snowflake = Schema.String.check(Schema.isPattern(/^\d{17,20}$/u));

export const bossStrategySetupSchema = Schema.Struct({ forum_id: snowflake });

const decodeBossStrategySetup = Schema.decodeUnknownOption(bossStrategySetupSchema);

export type BossStrategySetup = typeof bossStrategySetupSchema.Type;

export type StrategyStatus = "draft" | "live" | "replaced" | "discarded";

const rowSchema = Schema.Struct({
  id: Schema.Int,
  boss: Schema.String,
  boss_key: Schema.String,
  status: Schema.Literals(["draft", "live", "replaced", "discarded"]),
  content: Schema.String,
  thread_id: Schema.String,
  message_id: Schema.NullOr(Schema.String),
  drafted_by: Schema.String,
  decided_by: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  decided_at: Schema.NullOr(Schema.String),
  raid_id: Schema.NullOr(Schema.Int),
  roster_proposal_id: Schema.NullOr(Schema.String),
  roster_ref: Schema.NullOr(Schema.String),
});

const decodeRow = Schema.decodeUnknownSync(rowSchema);

type StrategyRow = typeof rowSchema.Type;

export interface BossStrategyRecord extends Omit<StrategyRow, "content"> {
  readonly strategy: BossStrategy;
}

export interface RosterBinding {
  readonly raidId: number;
  readonly proposalId: string;
  readonly ref: string;
}

export type DecisionOutcome = "done" | "already_live" | "superseded" | "roster_changed" | "changed" | "closed" | "missing";

export const strategyEditEventSchema = Schema.Struct({
  kind: Schema.Literal("strategy_edit"),
  night: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  boss_key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  strategy_id: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(STRATEGY_LIMITS.editChars)),
});

const decodeStrategyEdit = Schema.decodeUnknownOption(strategyEditEventSchema);

export type StrategyEditEvent = typeof strategyEditEventSchema.Type;

export const STRATEGY_EDIT_RETRY_HOURS = 48;

export const STRATEGY_EDIT_CLAIM_SECONDS = 120;

export interface PendingStrategyEdit {
  readonly eventId: string;
  readonly seq: number;
  readonly at: number;
  readonly edit: StrategyEditEvent;
}

export type StrategyEditOutcome =
  | { readonly outcome: "drafted"; readonly strategyId: number }
  | { readonly outcome: "refused"; readonly reason: string; readonly detail?: string; readonly strategyId?: number };

export class StrategyStoreError extends Data.TaggedError("StrategyStoreError")<{
  readonly reason: string;
}> {}

export const mapStrategyError = (error: D1Failed): D1Failed =>
  error.cause instanceof StrategyStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

const COLUMNS = "id, boss, boss_key, status, content, thread_id, message_id, drafted_by, decided_by, created_at, decided_at, raid_id, roster_proposal_id, roster_ref";

const ROSTER_CURRENT = (draft: string): string =>
  `(${draft}.raid_id IS NULL OR (EXISTS (SELECT 1 FROM raids AS raid WHERE raid.id = ${draft}.raid_id AND raid.status <> 'cancelled') AND ${draft}.roster_proposal_id = (${latestConfirmedProposalIdSql(`${draft}.raid_id`)})))`;

function toRecord(raw: StrategyRow): BossStrategyRecord {
  const { content, ...row } = raw;
  const parsed = parseStoredStrategy(JSON.parse(content));

  if (!parsed.ok) throw new StrategyStoreError({ reason: `Boss strategy ${row.id} is not valid: ${parsed.error}` });

  return { ...row, strategy: parsed.strategy };
}

function makeStrategyService(db: D1Database) {
  const readBossStrategy = (id: number): Effect.Effect<BossStrategyRecord | null, D1Failed> =>
    tryD1("strategy.readBossStrategy", async () => {
      const row = await db.prepare(`SELECT ${COLUMNS} FROM boss_strategies WHERE id = ?`).bind(id).first<StrategyRow>();

      return row === null ? null : toRecord(decodeRow(row));
    });

  return {
    readSetup: (): Effect.Effect<BossStrategySetup | null, D1Failed> =>
      tryD1("strategy.readSetup", async () => {
        const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(SETUP_KEY).first<{ readonly value: string }>();

        if (row === null) return null;

        try {
          const parsed = decodeBossStrategySetup(JSON.parse(row.value));

          return Option.isSome(parsed) ? parsed.value : null;
        } catch {
          return null;
        }
      }),

    saveSetup: (setup: BossStrategySetup, actorId: string, now: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("strategy.saveSetup", () =>
        db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
          .bind(SETUP_KEY, JSON.stringify(setup), now, actorId).run(),
      )),

    readBossStrategy,

    listLive: (): Effect.Effect<readonly BossStrategyRecord[], D1Failed> =>
      tryD1("strategy.listLive", async () => {
        const rows = await db.prepare(`SELECT ${COLUMNS} FROM boss_strategies WHERE status = 'live' ORDER BY boss_key`).all<StrategyRow>();

        return rows.results.flatMap(row => {
          try {
            return [toRecord(decodeRow(row))];
          } catch (error) {
            const label = error instanceof StrategyStoreError ? "invalid_strategy" : classifyFailure(error);

            console.warn(JSON.stringify({ event: "boss_strategy_invalid", id: row.id, error: label }));

            return [];
          }
        });
      }),

    findNewer: (key: string, afterId: number, ownDrafter: string): Effect.Effect<number | null, D1Failed> =>
      tryD1("strategy.findNewer", async () => {
        const row = await db.prepare("SELECT id FROM boss_strategies WHERE boss_key = ? AND id > ? AND (status = 'live' OR (status = 'draft' AND drafted_by <> ?)) ORDER BY id DESC LIMIT 1")
          .bind(key, afterId, ownDrafter).first<{ readonly id: number }>();

        return row?.id ?? null;
      }),

    readLive: (key: string): Effect.Effect<BossStrategyRecord | null, D1Failed> =>
      tryD1("strategy.readLive", async () => {
        const row = await db.prepare(`SELECT ${COLUMNS} FROM boss_strategies WHERE status = 'live' AND boss_key = ?`).bind(key).first<StrategyRow>();

        return row === null ? null : toRecord(decodeRow(row));
      }),

    saveDraft: (input: { readonly strategy: BossStrategy; readonly threadId: string; readonly draftedBy: string; readonly now: string; readonly roster?: RosterBinding | undefined }): Effect.Effect<BossStrategyRecord, D1Failed> =>
      Effect.gen(function* () {
        const { strategy, threadId, draftedBy, now, roster } = input;
        const content = storedContent(strategy);
        const key = bossKey(strategy.boss);
        const raidId = roster?.raidId ?? null;
        const proposalId = roster?.proposalId ?? null;
        const ref = roster?.ref ?? null;

        const readEarlier = tryD1("strategy.saveDraft.earlier", async () => {
          const earlier = await db.prepare(`SELECT ${COLUMNS} FROM boss_strategies WHERE thread_id = ? AND boss_key = ? AND drafted_by = ? AND status = 'draft' ORDER BY id DESC LIMIT 1`)
            .bind(threadId, key, draftedBy).first<StrategyRow>();

          return earlier === null ? null : toRecord(decodeRow(earlier));
        });

        let found = yield* readEarlier;

        if (found !== null && found.message_id === null) {
          const { id } = found;

          const updated = yield* tryD1("strategy.saveDraft.updateUnposted", () =>
            db.prepare("UPDATE boss_strategies SET content = ?, boss = ?, raid_id = ?, roster_proposal_id = ?, roster_ref = ? WHERE id = ? AND status = 'draft' AND message_id IS NULL")
              .bind(content, strategy.boss, raidId, proposalId, ref, id).run(),
          );

          if (updated.meta.changes === 1) return { ...found, boss: strategy.boss, strategy, raid_id: raidId, roster_proposal_id: proposalId, roster_ref: ref };
          found = yield* readEarlier;
        }

        if (found !== null && found.raid_id === raidId && found.roster_proposal_id === proposalId && found.roster_ref === ref && JSON.stringify(found.strategy) === JSON.stringify(strategy)) return found;

        const saved = yield* tryD1("strategy.saveDraft.insert", () =>
          db.prepare("INSERT INTO boss_strategies (night, boss, boss_key, status, content, thread_id, drafted_by, created_at, raid_id, roster_proposal_id, roster_ref) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)")
            .bind(LEGACY_NIGHT, strategy.boss, key, content, threadId, draftedBy, now, raidId, proposalId, ref).run(),
        );

        const record = yield* readBossStrategy(saved.meta.last_row_id);

        if (record === null) {
          return yield* Effect.fail(new D1Failed({ operation: "strategy.saveDraft", cause: new StrategyStoreError({ reason: "The boss strategy draft was not saved." }) }));
        }

        return record;
      }),

    setMessage: (id: number, messageId: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("strategy.setMessage", () =>
        db.prepare("UPDATE boss_strategies SET message_id = ? WHERE id = ? AND status = 'draft'").bind(messageId, id).run(),
      )),

    updateDraft: (id: number, strategy: BossStrategy, expected: BossStrategy): Effect.Effect<boolean, D1Failed> =>
      tryD1("strategy.updateDraft", async () => {
        const result = await db.prepare("UPDATE boss_strategies SET content = ? WHERE id = ? AND status = 'draft' AND content = ?")
          .bind(storedContent(strategy), id, storedContent(expected)).run();

        return result.meta.changes === 1;
      }),

    confirm: (id: number, actorId: string, now: string, expected: BossStrategy): Effect.Effect<DecisionOutcome, D1Failed> =>
      Effect.gen(function* () {
        const batch = db.batch;

        if (batch === undefined) {
          return yield* Effect.fail(new D1Failed({ operation: "strategy.confirm", cause: new StrategyStoreError({ reason: "The database cannot run a batch." }) }));
        }

        const current = yield* tryD1("strategy.confirm.checked", async () => {
          const row = await db.prepare(`SELECT ${COLUMNS} FROM boss_strategies WHERE id = ?`).bind(id).first<StrategyRow>();

          return row === null ? null : { raw: row.content, record: toRecord(decodeRow(row)) };
        });

        if (current === null) return "missing";

        if (current.record.status === "live") return "already_live";

        if (current.record.status !== "draft") return "closed";

        if (storedContent(current.record.strategy) !== storedContent(expected)) return "changed";
        const content = current.raw;

        const results = yield* tryD1("strategy.confirm.batch", () =>
          batch.call(db, [
            db.prepare(`UPDATE boss_strategies SET status = 'replaced', decided_at = ? WHERE status = 'live' AND id < ? AND EXISTS (SELECT 1 FROM boss_strategies AS draft WHERE draft.id = ? AND draft.status = 'draft' AND draft.content = ? AND draft.boss_key = boss_strategies.boss_key AND ${ROSTER_CURRENT("draft")})`).bind(now, id, id, content),
            db.prepare(`UPDATE boss_strategies SET status = 'live', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'draft' AND content = ? AND ${ROSTER_CURRENT("boss_strategies")} AND NOT EXISTS (SELECT 1 FROM boss_strategies AS newer WHERE newer.status = 'live' AND newer.boss_key = boss_strategies.boss_key)`).bind(actorId, now, id, content),
          ]),
        );

        if (results[1]?.meta.changes === 1) return "done";

        const row = yield* tryD1("strategy.confirm.current", () =>
          db.prepare(`SELECT status, content = ? AS unchanged, COALESCE(${ROSTER_CURRENT("boss_strategies")}, 0) AS current FROM boss_strategies WHERE id = ?`).bind(content, id).first<{ readonly status: StrategyStatus; readonly unchanged: number; readonly current: number }>(),
        );

        if (row === null) return "missing";

        if (row.status === "draft") return row.unchanged === 0 ? "changed" : row.current === 0 ? "roster_changed" : "superseded";

        return row.status === "live" ? "already_live" : "closed";
      }),

    discard: (id: number, actorId: string, now: string, expected: BossStrategy): Effect.Effect<Exclude<DecisionOutcome, "already_live">, D1Failed> =>
      Effect.gen(function* () {
        const current = yield* tryD1("strategy.discard.checked", async () => {
          const row = await db.prepare(`SELECT ${COLUMNS} FROM boss_strategies WHERE id = ?`).bind(id).first<StrategyRow>();

          return row === null ? null : { raw: row.content, record: toRecord(decodeRow(row)) };
        });

        if (current === null) return "missing";

        if (current.record.status !== "draft") return "closed";

        if (storedContent(current.record.strategy) !== storedContent(expected)) return "changed";

        const result = yield* tryD1("strategy.discard.update", () =>
          db.prepare("UPDATE boss_strategies SET status = 'discarded', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'draft' AND content = ?")
            .bind(actorId, now, id, current.raw).run(),
        );

        if (result.meta.changes === 1) return "done";

        const row = yield* tryD1("strategy.discard.exists", () =>
          db.prepare("SELECT status FROM boss_strategies WHERE id = ?").bind(id).first<{ readonly status: StrategyStatus }>(),
        );

        if (row === null) return "missing";

        return row.status === "draft" ? "changed" : "closed";
      }),

    discardUnposted: (id: number, now: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("strategy.discardUnposted", async () => {
        const result = await db.prepare("UPDATE boss_strategies SET status = 'discarded', decided_at = ? WHERE id = ? AND status = 'draft' AND message_id IS NULL").bind(now, id).run();

        return result.meta.changes === 1;
      }),

    listPendingEdits: (deviceId: string, since: string, limit: number): Effect.Effect<readonly PendingStrategyEdit[], D1Failed> =>
      tryD1("strategy.listPendingEdits", async () => {
        const rows = await db.prepare(`SELECT e.event_id, e.seq, e.at, e.payload FROM addon_events e
          LEFT JOIN addon_strategy_edits d ON d.event_id = e.event_id
          WHERE e.device_id = ? AND e.kind = 'strategy_edit' AND e.valid = 1 AND d.event_id IS NULL AND e.received_at >= ?
          ORDER BY e.received_at, e.seq LIMIT ?`).bind(deviceId, since, limit).all<{ readonly event_id: string; readonly seq: number; readonly at: number; readonly payload: string }>();

        return rows.results.flatMap(row => {
          try {
            const parsed = decodeStrategyEdit(JSON.parse(row.payload));

            return Option.isSome(parsed) ? [{ eventId: row.event_id, seq: row.seq, at: row.at, edit: parsed.value }] : [];
          } catch {
            return [];
          }
        });
      }),

    recordEditOutcome: (eventId: string, result: StrategyEditOutcome, now: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("strategy.recordEditOutcome", () => {
        const reason = result.outcome === "refused" ? result.reason : "";
        const detail = result.outcome === "refused" ? result.detail ?? "" : "";
        const strategyId = result.strategyId ?? null;

        return db.prepare("INSERT INTO addon_strategy_edits (event_id, outcome, reason, detail, strategy_id, decided_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING")
          .bind(eventId, result.outcome, reason, detail.slice(0, 300), strategyId, now).run();
      })),

    claimEdit: (eventId: string, now: string, expired: string): Effect.Effect<boolean, D1Failed> =>
      tryD1("strategy.claimEdit", async () => {
        const claimed = await db.prepare(`INSERT INTO addon_strategy_edit_claims (event_id, claimed_at) VALUES (?, ?)
          ON CONFLICT (event_id) DO UPDATE SET claimed_at = excluded.claimed_at WHERE addon_strategy_edit_claims.claimed_at < ?`)
          .bind(eventId, now, expired).run();

        return claimed.meta.changes === 1;
      }),

    releaseEdit: (eventId: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("strategy.releaseEdit", () =>
        db.prepare("DELETE FROM addon_strategy_edit_claims WHERE event_id = ?").bind(eventId).run(),
      )),
  };
}

export type StrategyService = ReturnType<typeof makeStrategyService>;

export class StrategyStore extends Context.Service<StrategyStore, StrategyService>()("tiger/bot/StrategyStore") {
  static layer(db: D1Database): Layer.Layer<StrategyStore> {
    return Layer.succeed(StrategyStore, StrategyStore.of(makeStrategyService(db)));
  }
}
