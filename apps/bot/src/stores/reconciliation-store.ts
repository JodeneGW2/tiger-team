import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { prepareBotEventStatement } from "./bot-log-store.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import { ROLE_OVERRIDES_SQL } from "./role-store.ts";

export class ReconciliationStoreError extends Data.TaggedError("ReconciliationStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

function failStore(operation: string, reason: string): Effect.Effect<never, D1Failed> {
  return Effect.fail(new D1Failed({
    operation,
    cause: new ReconciliationStoreError({ operation, reason }),
  }));
}

const MEMBERS_SQL = `SELECT m.id, m.display_name, m.rank, m.founding, m.duties, m.crew,
  c.class, c.role, c.spec, ${ROLE_OVERRIDES_SQL} AS role_overrides, c.first_name || ' ' || c.last_name AS name
  FROM members AS m LEFT JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
  WHERE m.left_at IS NULL`;

export interface NicknameCooldownRow {
  readonly member_id: string;
  readonly nickname: string;
}

export interface RawReconcileMemberRow {
  readonly id: string;
  readonly display_name: string;
  readonly rank: string;
  readonly founding: number;
  readonly duties: string;
  readonly crew: string | null;
  readonly class: string | null;
  readonly role: string | null;
  readonly spec: string | null;
  readonly role_overrides?: string;
  readonly name: string | null;
}

export type CommitVerifiedNicknameInput = {
  readonly memberId: string;
  readonly target: string;
  readonly now: string;
} & (
  | { readonly outcome: "set"; readonly previousDisplayName: string }
  | { readonly outcome: "refused"; readonly logKey: string; readonly line: string }
);

export class ReconciliationStore extends Context.Service<ReconciliationStore, {
  readonly supportsBatch: boolean;
  readonly isCrewFresh: (memberId: string, cutoff: string) => Effect.Effect<boolean, D1Failed>;
  readonly updateCrewFromDiscord: (memberId: string, liveCrew: string | null, oldCrew: string | null, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly claimSpecReminder: (memberId: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly readSpecReminderOutcome: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly setSpecReminderOutcome: (memberId: string, outcome: "closed" | "failed" | "queued") => Effect.Effect<void, D1Failed>;
  readonly deletePendingSpecReminder: (memberId: string) => Effect.Effect<void, D1Failed>;
  readonly commitVerifiedNickname: (input: CommitVerifiedNicknameInput) => Effect.Effect<void, D1Failed>;
  readonly claimReconciliationLease: (slot: number, token: string, leaseUntil: number, started: number) => Effect.Effect<boolean, D1Failed>;
  readonly readMemberAndRenewLease: (memberId: string, token: string, newLeaseUntil: number, nowMs: number) => Effect.Effect<{ readonly current: RawReconcileMemberRow | null; readonly renewed: boolean }, D1Failed>;
  readonly readActiveNicknameCooldowns: (now: string) => Effect.Effect<readonly NicknameCooldownRow[], D1Failed>;
  readonly readCursor: () => Effect.Effect<string, D1Failed>;
  readonly listActiveMembers: (cursor: string) => Effect.Effect<readonly RawReconcileMemberRow[], D1Failed>;
  readonly updateCursor: (memberId: string, token: string) => Effect.Effect<void, D1Failed>;
  readonly releaseLease: (retryAt: number, token: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/ReconciliationStore") {
  static layer(db: D1Database): Layer.Layer<ReconciliationStore> {
    return Layer.succeed(ReconciliationStore, ReconciliationStore.of({
      supportsBatch: db.batch !== undefined,

      isCrewFresh: (memberId, cutoff) => tryD1("reconciliation.isCrewFresh", async () =>
        await db.prepare("SELECT 1 AS found FROM members WHERE id = ? AND julianday(crew_set_at) > julianday(?)")
          .bind(memberId, cutoff).first() !== null),

      updateCrewFromDiscord: (memberId, liveCrew, oldCrew, now) => tryD1("reconciliation.updateCrewFromDiscord", async () => {
        const changed = await db.prepare("UPDATE members SET crew_set_at = ?, crew = ? WHERE id = ? AND left_at IS NULL AND crew IS ?")
          .bind(now, liveCrew, memberId, oldCrew).run();

        return changed.meta.changes === 1;
      }),

      claimSpecReminder: (memberId, now) => tryD1("reconciliation.claimSpecReminder", async () => {
        const claimed = await db.prepare("INSERT OR IGNORE INTO member_spec_reminders (member_id, attempted_at, outcome) VALUES (?, ?, 'pending')")
          .bind(memberId, now).run();

        return claimed.meta.changes === 1;
      }),

      readSpecReminderOutcome: memberId => tryD1("reconciliation.readSpecReminderOutcome", async () => {
        const row = await db.prepare("SELECT outcome FROM member_spec_reminders WHERE member_id = ?")
          .bind(memberId).first<{ readonly outcome: string }>();

        return row?.outcome ?? null;
      }),

      setSpecReminderOutcome: (memberId, outcome) => Effect.asVoid(tryD1("reconciliation.setSpecReminderOutcome", () =>
        db.prepare("UPDATE member_spec_reminders SET outcome = ? WHERE member_id = ?").bind(outcome, memberId).run())),

      deletePendingSpecReminder: memberId => Effect.asVoid(tryD1("reconciliation.deletePendingSpecReminder", () =>
        db.prepare("DELETE FROM member_spec_reminders WHERE member_id = ? AND outcome = 'pending'").bind(memberId).run())),

      commitVerifiedNickname: input => {
        if (db.batch === undefined) {
          return failStore("reconciliation.commitVerifiedNickname", "D1 batch is required for a nickname change");
        }

        const batch = db.batch.bind(db);

        return Effect.asVoid(tryD1("reconciliation.commitVerifiedNickname", () => {
          const record = db.prepare(`INSERT INTO member_nickname_sets (member_id, nickname, outcome, attempted_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(member_id) DO UPDATE SET nickname = excluded.nickname, outcome = excluded.outcome, attempted_at = excluded.attempted_at`)
            .bind(input.memberId, input.target, input.outcome, input.now);

          if (input.outcome === "refused") return batch([record, prepareBotEventStatement(db, input.logKey, input.line, input.now)]);

          return batch([
            record,
            db.prepare("UPDATE members SET display_name = ? WHERE id = ? AND left_at IS NULL AND display_name = ?")
              .bind(input.target.normalize("NFKC"), input.memberId, input.previousDisplayName),
          ]);
        }));
      },

      claimReconciliationLease: (slot, token, leaseUntil, started) => tryD1("reconciliation.claimReconciliationLease", async () => {
        const claimed = await db.prepare(`UPDATE member_reconciliation SET last_slot = ?, lease_token = ?, lease_until = ?
    WHERE id = 1 AND last_slot < ? AND lease_until <= ? AND retry_at <= ?`)
          .bind(slot, token, leaseUntil, slot, started, started).run();

        return claimed.meta.changes === 1;
      }),

      readMemberAndRenewLease: (memberId, token, newLeaseUntil, nowMs) => tryD1("reconciliation.readMemberAndRenewLease", async () => {
        const current = await db.prepare(`${MEMBERS_SQL} AND m.id = ?`).bind(memberId).first<RawReconcileMemberRow>();

        const lease = await db.prepare("UPDATE member_reconciliation SET lease_until = ? WHERE id = 1 AND lease_token = ? AND lease_until > ?")
          .bind(newLeaseUntil, token, nowMs).run();

        return { current, renewed: lease.meta.changes === 1 };
      }),

      readActiveNicknameCooldowns: now => tryD1("reconciliation.readActiveNicknameCooldowns", async () =>
        (await db.prepare(`SELECT member_id, nickname FROM member_nickname_sets
      WHERE unixepoch(?) < unixepoch(attempted_at) + CASE outcome WHEN 'set' THEN 3600 ELSE 86400 END`)
          .bind(now).all<NicknameCooldownRow>()).results),

      readCursor: () => tryD1("reconciliation.readCursor", async () => {
        const state = await db.prepare("SELECT cursor FROM member_reconciliation WHERE id = 1").first<{ readonly cursor: string }>();

        return state?.cursor ?? "";
      }),

      listActiveMembers: cursor => tryD1("reconciliation.listActiveMembers", async () =>
        (await db.prepare(`${MEMBERS_SQL} ORDER BY m.id <= ?, m.id`).bind(cursor).all<RawReconcileMemberRow>()).results),

      updateCursor: (memberId, token) => Effect.asVoid(tryD1("reconciliation.updateCursor", () =>
        db.prepare("UPDATE member_reconciliation SET cursor = ? WHERE id = 1 AND lease_token = ?").bind(memberId, token).run())),

      releaseLease: (retryAt, token) => Effect.asVoid(tryD1("reconciliation.releaseLease", () =>
        db.prepare("UPDATE member_reconciliation SET lease_token = NULL, lease_until = 0, retry_at = ? WHERE id = 1 AND lease_token = ?")
          .bind(retryAt, token).run())),
    }));
  }
}
