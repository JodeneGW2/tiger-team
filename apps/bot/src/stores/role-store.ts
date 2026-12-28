import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { D1Failed, tryD1 } from "./d1.ts";
import {
  prepareCompleteFoundingRanksJobStatement,
  prepareFoundingRanksPostsJobStatement,
  FOUNDING_PASS_OWNED_SQL,
  prepareStartFoundingRanksJobStatement,
} from "./jobs-store.ts";

export class RoleStoreError extends Data.TaggedError("RoleStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

export const mapRoleError = (error: D1Failed): D1Failed =>
  error.cause instanceof RoleStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

function failStore(operation: string, reason: string): Effect.Effect<never, D1Failed> {
  return Effect.fail(new D1Failed({
    operation,
    cause: new RoleStoreError({ operation, reason }),
  }));
}

export const ROLE_OVERRIDES_SQL = `CASE WHEN m.left_at IS NOT NULL THEN '[]' ELSE (SELECT json_group_array(json_object('role_id', role_id, 'mode', mode)) FROM
  (SELECT role_id, mode FROM member_discord_role_overrides WHERE member_id = m.id ORDER BY role_id)) END`;

const OVERRIDE_STATE_SQL = `(SELECT json_group_array(json_object('role_id', role_id, 'mode', mode, 'set_by', set_by, 'set_at', set_at)) FROM
  (SELECT role_id, mode, set_by, set_at FROM member_discord_role_overrides WHERE member_id = m.id ORDER BY role_id))`;

const FOUNDING_PASS = "maintenance:founding-raiders:2026-10-05";

const FOUNDING_MATCH_SQL = `m.founding = 1 AND m.rank IN ('trial', 'member', 'founding') AND m.left_at IS NULL
  AND EXISTS (SELECT 1 FROM characters c WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL)`;

const pendingRoleOverrideRowSchema = Schema.Struct({
  member_id: Schema.String,
  id: Schema.Int,
  class: Schema.String,
  spec: Schema.String,
  role: Schema.String,
  overrides: Schema.String,
});

const decodePendingRoleOverrideRows = Schema.decodeUnknownSync(Schema.Array(pendingRoleOverrideRowSchema));

export type PendingRoleOverrideRow = typeof pendingRoleOverrideRowSchema.Type;

export interface ApplyRoleOverrideInput {
  readonly memberId: string;
  readonly characterId: number;
  readonly nextClass: string;
  readonly nextSpec: string;
  readonly nextRole: string;
  readonly prevClass: string;
  readonly prevSpec: string;
  readonly prevRole: string;
  readonly overrides: string;
}

export interface RoleDeliveryRow {
  readonly member_id: string;
  readonly desired_class: string | null;
  readonly desired_role: string | null;
  readonly revision: number;
  readonly attempts: number;
  readonly managed_role_ids: string;
  readonly role_overrides: string;
}

export interface FinishRoleDeliveryInput {
  readonly memberId: string;
  readonly revision: number;
  readonly error: string | null;
  readonly retryAt: string;
  readonly now: string;
  readonly token: string;
}

export class RoleStore extends Context.Service<RoleStore, {
  readonly listPendingRoleOverrides: () => Effect.Effect<readonly PendingRoleOverrideRow[], D1Failed>;
  readonly applyMigratedRoleOverride: (input: ApplyRoleOverrideInput) => Effect.Effect<void, D1Failed>;
  readonly reconcileMemberRoles: (configKey: string, configIdsJson: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly isDeliveryCurrent: (memberId: string, revision: number, token: string) => Effect.Effect<boolean, D1Failed>;
  readonly listDueDeliveries: (now: string, memberId: string | null, limit: number) => Effect.Effect<readonly RoleDeliveryRow[], D1Failed>;
  readonly claimDelivery: (memberId: string, revision: number, token: string, leaseUntil: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly finishDelivery: (input: FinishRoleDeliveryInput) => Effect.Effect<void, D1Failed>;
  readonly runFoundingRanksPass: (channelId: string, now: string, token: string) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/RoleStore") {
  static layer(db: D1Database): Layer.Layer<RoleStore> {
    return Layer.succeed(RoleStore, RoleStore.of({
      listPendingRoleOverrides: () => tryD1("role.listPendingRoleOverrides", async () => {
        const rows = await db.prepare(`SELECT m.id AS member_id, c.id, c.class, c.spec, c.role, ${OVERRIDE_STATE_SQL} AS overrides
    FROM members AS m JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
    WHERE m.left_at IS NULL AND EXISTS (SELECT 1 FROM member_discord_role_overrides WHERE member_id = m.id)`).all();

        return decodePendingRoleOverrideRows(rows.results);
      }),

      applyMigratedRoleOverride: input => {
        if (db.batch === undefined) {
          return failStore("role.applyMigratedRoleOverride", "D1 batch support is required for role migration");
        }

        const batch = db.batch.bind(db);

        return Effect.asVoid(tryD1("role.applyMigratedRoleOverride", () => batch([
          db.prepare(`UPDATE characters SET class = ?, spec = ?, role = ?
        WHERE id = ? AND member_id = ? AND is_main = 1 AND archived_at IS NULL AND class = ? AND spec = ? AND role = ?
          AND EXISTS (SELECT 1 FROM members AS m WHERE m.id = ? AND m.left_at IS NULL AND ${OVERRIDE_STATE_SQL} = ?)`)
            .bind(input.nextClass, input.nextSpec, input.nextRole, input.characterId, input.memberId, input.prevClass, input.prevSpec, input.prevRole, input.memberId, input.overrides),
          db.prepare("DELETE FROM member_discord_role_overrides WHERE member_id = ? AND changes() = 1").bind(input.memberId),
        ])));
      },

      reconcileMemberRoles: (configKey, configIdsJson, now) => Effect.asVoid(tryD1("role.reconcileMemberRoles", () =>
        db.prepare(`
    INSERT INTO member_role_sync
      (member_id, desired_class, desired_role, config_key, managed_role_ids, next_attempt_at, updated_at, role_overrides)
    SELECT m.id, lower(trim(c.class)), c.role, ?, ?, ?, ?, ${ROLE_OVERRIDES_SQL}
    FROM members AS m
    LEFT JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1
      AND c.archived_at IS NULL AND m.left_at IS NULL
    WHERE true
    ON CONFLICT(member_id) DO UPDATE SET
      desired_class = excluded.desired_class, desired_role = excluded.desired_role,
      config_key = excluded.config_key, role_overrides = excluded.role_overrides,
      managed_role_ids = (SELECT json_group_array(value) FROM (
        SELECT value FROM json_each(member_role_sync.managed_role_ids)
        UNION SELECT value FROM json_each(excluded.managed_role_ids)
      )),
      revision = member_role_sync.revision + 1, attempts = 0,
      next_attempt_at = excluded.next_attempt_at, last_error = NULL, updated_at = excluded.updated_at
    WHERE member_role_sync.desired_class IS NOT excluded.desired_class
      OR member_role_sync.desired_role IS NOT excluded.desired_role
      OR member_role_sync.config_key <> excluded.config_key
      OR member_role_sync.role_overrides <> excluded.role_overrides
  `).bind(configKey, configIdsJson, now, now).run())),

      isDeliveryCurrent: (memberId, revision, token) => tryD1("role.isDeliveryCurrent", async () => {
        const row = await db.prepare(`
    SELECT 1 AS ok FROM member_role_sync AS s JOIN members AS m ON m.id = s.member_id
    LEFT JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1
      AND c.archived_at IS NULL AND m.left_at IS NULL
    WHERE s.member_id = ? AND s.revision = ? AND s.lease_token = ?
      AND s.desired_class IS lower(trim(c.class)) AND s.desired_role IS c.role
      AND s.role_overrides = ${ROLE_OVERRIDES_SQL}
  `).bind(memberId, revision, token).first<{ readonly ok: number }>();

        return row !== null;
      }),

      listDueDeliveries: (now, memberId, limit) => tryD1("role.listDueDeliveries", async () => {
        const rows = await db.prepare(`
    SELECT member_id, desired_class, desired_role, revision, attempts, managed_role_ids, role_overrides
    FROM member_role_sync WHERE completed_revision < revision AND next_attempt_at <= ?
      AND (lease_until IS NULL OR lease_until <= ?)
      AND (? IS NULL OR member_id = ?)
    ORDER BY next_attempt_at, member_id LIMIT ?
  `).bind(now, now, memberId, memberId, limit).all<RoleDeliveryRow>();

        return rows.results;
      }),

      claimDelivery: (memberId, revision, token, leaseUntil, now) => tryD1("role.claimDelivery", async () => {
        const claim = await db.prepare(`
      UPDATE member_role_sync SET lease_token = ?, lease_until = ?
      WHERE member_id = ? AND revision = ? AND completed_revision < revision
        AND (lease_until IS NULL OR lease_until <= ?)
    `).bind(token, leaseUntil, memberId, revision, now).run();

        return claim.meta.changes === 1;
      }),

      finishDelivery: input => Effect.asVoid(tryD1("role.finishDelivery", () =>
        db.prepare(`
      UPDATE member_role_sync SET
        completed_revision = CASE WHEN revision = ? AND ? IS NULL THEN revision ELSE completed_revision END,
        attempts = CASE WHEN revision = ? THEN attempts + 1 ELSE attempts END,
        next_attempt_at = CASE WHEN revision = ? THEN ? ELSE next_attempt_at END,
        last_error = CASE WHEN revision = ? THEN ? ELSE last_error END,
        lease_token = NULL, lease_until = NULL, updated_at = ?
      WHERE member_id = ? AND lease_token = ?
    `).bind(input.revision, input.error, input.revision, input.revision, input.retryAt, input.revision, input.error, input.now, input.memberId, input.token).run())),

      runFoundingRanksPass: (channelId, now, token) => Effect.gen(function* () {
        const completed = yield* tryD1("role.runFoundingRanksPass", () =>
          db.prepare("SELECT id FROM jobs WHERE job_key = ? AND state = 'done'").bind(FOUNDING_PASS).first());

        if (completed !== null) return;

        if (db.batch === undefined) {
          return yield* failStore("role.runFoundingRanksPass", "Founding rank changes need a D1 batch");
        }

        const actors = yield* tryD1("role.runFoundingRanksPass", () =>
          db.prepare("SELECT id FROM members WHERE rank = 'gm' AND left_at IS NULL").all<{ readonly id: string }>());

        const actor = actors.results[0];

        if (actors.results.length !== 1 || actor === undefined) {
          return yield* failStore("role.runFoundingRanksPass", "Founding rank changes need one active GM");
        }

        const batch = db.batch.bind(db);

        yield* tryD1("role.runFoundingRanksPass", () => batch([
          prepareStartFoundingRanksJobStatement(db, { passKey: FOUNDING_PASS, token, now }),
          prepareFoundingRanksPostsJobStatement(db, {
            passKey: FOUNDING_PASS,
            channelId,
            now,
            token,
            matchSql: FOUNDING_MATCH_SQL,
          }),
          db.prepare(`UPDATE members AS m SET rank = 'raider', rank_set_by = ?, rank_set_at = ?
      WHERE ${FOUNDING_MATCH_SQL} AND ${FOUNDING_PASS_OWNED_SQL}`).bind(actor.id, now, FOUNDING_PASS, token),
          prepareCompleteFoundingRanksJobStatement(db, { passKey: FOUNDING_PASS, token, now }),
        ]));
      }),
    }));
  }
}
