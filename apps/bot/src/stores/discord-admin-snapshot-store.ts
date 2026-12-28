import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type { D1Database, D1Value } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";
import { heldWhere, prepareUpsertPreparedOwnerEffectStatement, type JournalKey, type JournalWriter, type UpsertPreparedOwnerEffectInput } from "./operation-journal-store.ts";

const characterOwnerRowSchema = Schema.Struct({
  class: Schema.String,
  spec: Schema.String,
  role: Schema.String,
});

const overrideOwnerRowSchema = Schema.Struct({
  mode: Schema.String,
  set_by: Schema.String,
  set_at: Schema.String,
});

const memberOwnerRowSchema = Schema.Struct({
  rank: Schema.String,
  founding: Schema.Finite,
  duties: Schema.String,
  rank_set_by: Schema.NullOr(Schema.String),
  rank_set_at: Schema.NullOr(Schema.String),
});

const decodeCharacterOwnerRow = Schema.decodeUnknownSync(characterOwnerRowSchema);

const decodeOverrideOwnerRow = Schema.decodeUnknownSync(overrideOwnerRowSchema);

const decodeMemberOwnerRow = Schema.decodeUnknownSync(memberOwnerRowSchema);

export type CharacterOwnerRow = typeof characterOwnerRowSchema.Type;

export type OverrideOwnerRow = typeof overrideOwnerRowSchema.Type;

export type MemberOwnerRow = typeof memberOwnerRowSchema.Type;

export type OwnerRow = CharacterOwnerRow | OverrideOwnerRow | MemberOwnerRow;

export type OwnerRowTarget =
  | { readonly kind: "character"; readonly id: string; readonly memberId: string }
  | { readonly kind: "override"; readonly memberId: string; readonly roleId: string }
  | { readonly kind: "member"; readonly id: string };

export type ColumnValue = readonly [string, D1Value];

export type RestoreOwnerTarget =
  | {
    readonly kind: "character";
    readonly id: string;
    readonly memberId: string;
    readonly before: { readonly class: string; readonly spec: string; readonly role: string };
  }
  | {
    readonly kind: "member";
    readonly id: string;
    readonly before: readonly ColumnValue[];
  };

export interface RestoreOwnerInput {
  readonly target: RestoreOwnerTarget;
  readonly expected: readonly ColumnValue[];
  readonly key: JournalKey;
  readonly writer: JournalWriter;
}

export type RestoreOwnerResult = "restored" | "not_applied" | "batch_required";

export class DiscordAdminSnapshotStore extends Context.Service<DiscordAdminSnapshotStore, {
  readonly readOwnerRow: (target: OwnerRowTarget) => Effect.Effect<OwnerRow | null, D1Failed>;
  readonly upsertPreparedOwnerEffect: (input: UpsertPreparedOwnerEffectInput) => Effect.Effect<boolean, D1Failed>;
  readonly restoreOwner: (input: RestoreOwnerInput) => Effect.Effect<RestoreOwnerResult, D1Failed>;
  readonly readUndoState: (key: JournalKey) => Effect.Effect<string | null, D1Failed>;
  readonly markUndoDone: (key: JournalKey) => Effect.Effect<void, D1Failed>;
  readonly insertUndoRunning: (key: JournalKey) => Effect.Effect<void, D1Failed>;
  readonly markUndoDoneFenced: (key: JournalKey, writer: JournalWriter) => Effect.Effect<boolean, D1Failed>;
  readonly listDoneUndoActions: (message: string, step: number) => Effect.Effect<readonly number[], D1Failed>;
}>()("tiger/bot/DiscordAdminSnapshotStore") {
  static layer(db: D1Database): Layer.Layer<DiscordAdminSnapshotStore> {
    return Layer.succeed(DiscordAdminSnapshotStore, DiscordAdminSnapshotStore.of({
      readOwnerRow: target => Match.value(target).pipe(
        Match.discriminatorsExhaustive("kind")({
          character: current => tryD1("discord-admin-snapshot.readOwnerRow", () =>
            db.prepare("SELECT class, spec, role FROM characters WHERE id = ? AND member_id = ? AND is_main = 1 AND archived_at IS NULL")
              .bind(current.id, current.memberId).first()).pipe(
            Effect.map(row => row === null ? null : decodeCharacterOwnerRow(row)),
          ),
          override: current => tryD1("discord-admin-snapshot.readOwnerRow", () =>
            db.prepare("SELECT mode, set_by, set_at FROM member_discord_role_overrides WHERE member_id = ? AND role_id = ?")
              .bind(current.memberId, current.roleId).first()).pipe(
            Effect.map(row => row === null ? null : decodeOverrideOwnerRow(row)),
          ),
          member: current => tryD1("discord-admin-snapshot.readOwnerRow", () =>
            db.prepare("SELECT rank, founding, duties, rank_set_by, rank_set_at FROM members WHERE id = ? AND left_at IS NULL")
              .bind(current.id).first()).pipe(
            Effect.map(row => row === null ? null : decodeMemberOwnerRow(row)),
          ),
        }),
      ),
      upsertPreparedOwnerEffect: input => tryD1("discord-admin-snapshot.upsertPreparedOwnerEffect", async () => {
        const result = await prepareUpsertPreparedOwnerEffectStatement(db, input).run();

        return result.meta.changes === 1;
      }),
      restoreOwner: input => {
        if (db.batch === undefined) return Effect.succeed("batch_required");
        const batch = db.batch.bind(db);

        return tryD1("discord-admin-snapshot.restoreOwner", async () => {
          const held = heldWhere(input.writer);
          const conditions = input.expected.map(([key]) => `${key} IS ?`).join(" AND ");
          const expected = input.expected.map(([, value]) => value);

          const restore = Match.value(input.target).pipe(
            Match.discriminatorsExhaustive("kind")({
              character: current => db.prepare(`UPDATE characters SET class = ?, spec = ?, role = ? WHERE id = ? AND member_id = ? AND is_main = 1 AND archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM member_discord_role_overrides WHERE member_id = characters.member_id)
      AND ${conditions} AND ${held.sql}`)
                .bind(current.before.class, current.before.spec, current.before.role, current.id, current.memberId, ...expected, ...held.binds),
              member: current => db.prepare(`UPDATE members SET ${current.before.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ? AND left_at IS NULL AND ${conditions} AND ${held.sql}`)
                .bind(...current.before.map(([, value]) => value), current.id, ...expected, ...held.binds),
            }),
          );

          const results = await batch([
            restore,
            db.prepare("UPDATE discord_admin_undo_effects SET state = 'done' WHERE message_id = ? AND step = ? AND action = ? AND changes() = 1")
              .bind(input.key.message, input.key.step, input.key.action),
          ]);

          return results[1]?.meta.changes === 1 ? "restored" : "not_applied";
        });
      },
      readUndoState: key => tryD1("discord-admin-snapshot.readUndoState", async () =>
        (await db.prepare("SELECT state FROM discord_admin_undo_effects WHERE message_id = ? AND step = ? AND action = ?")
          .bind(key.message, key.step, key.action).first<{ readonly state: string }>())?.state ?? null),
      markUndoDone: key => Effect.asVoid(tryD1("discord-admin-snapshot.markUndoDone", () =>
        db.prepare("UPDATE discord_admin_undo_effects SET state = 'done' WHERE message_id = ? AND step = ? AND action = ?")
          .bind(key.message, key.step, key.action).run())),
      insertUndoRunning: key => Effect.asVoid(tryD1("discord-admin-snapshot.insertUndoRunning", () =>
        db.prepare("INSERT OR IGNORE INTO discord_admin_undo_effects (message_id, step, action, state) VALUES (?, ?, ?, 'running')")
          .bind(key.message, key.step, key.action).run())),
      markUndoDoneFenced: (key, writer) => tryD1("discord-admin-snapshot.markUndoDoneFenced", async () => {
        const held = heldWhere(writer);

        const marked = await db.prepare(`UPDATE discord_admin_undo_effects SET state = 'done' WHERE message_id = ? AND step = ? AND action = ? AND ${held.sql}`)
          .bind(key.message, key.step, key.action, ...held.binds).run();

        return marked.meta.changes === 1;
      }),
      listDoneUndoActions: (message, step) => tryD1("discord-admin-snapshot.listDoneUndoActions", async () =>
        (await db.prepare("SELECT action FROM discord_admin_undo_effects WHERE message_id = ? AND step = ? AND state = 'done'")
          .bind(message, step).all<{ readonly action: number }>()).results.map(row => row.action)),
    }));
  }
}
