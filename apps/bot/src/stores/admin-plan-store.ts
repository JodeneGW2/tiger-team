import { READ_ACTIVE_MEMBER_RANK_SQL } from "./raid-ranks.ts";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tryD1, tryD1Sync, type D1Failed } from "./d1.ts";
import { heldWhere, prepareCommitOwnerEffectStatement, type JournalWriter } from "./operation-journal-store.ts";

const SNOWFLAKE_PATTERN = /^\d{17,20}$/u;

const snowflake = Schema.String.check(Schema.isPattern(SNOWFLAKE_PATTERN));

export const rosterRankSchema = Schema.Literals(["gm", "officer", "raider", "trial", "reserve", "member", "founding"]);

export type RosterRank = typeof rosterRankSchema.Type;

export const rosterFlagBitSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const activeMemberRosterRowSchema = Schema.Struct({
  id: snowflake,
  display_name: Schema.String,
  rank: rosterRankSchema,
  founding: rosterFlagBitSchema,
  duties: Schema.String,
});

export type ActiveMemberRosterRow = typeof activeMemberRosterRowSchema.Type;

const memberRosterRowSchema = Schema.Struct({
  ...activeMemberRosterRowSchema.fields,
  left_at: Schema.Null,
});

export type MemberRosterRow = typeof memberRosterRowSchema.Type;

export type MemberRosterLookup =
  | { readonly status: "departed" }
  | { readonly status: "active"; readonly row: MemberRosterRow };

export const mainCharacterRowSchema = Schema.Struct({
  id: Schema.Int,
  class: Schema.String,
  spec: Schema.String,
  role: Schema.String,
});

export type MainCharacterRow = typeof mainCharacterRowSchema.Type;

const departedRosterRowSchema = Schema.Struct({
  left_at: Schema.Json.check(Schema.makeFilter(value => value !== null)),
});

const decodeDepartedRosterRowOption = Schema.decodeUnknownOption(departedRosterRowSchema);

const decodeActiveMemberRosterRow = Schema.decodeUnknownSync(activeMemberRosterRowSchema);

const decodeMemberRosterRow = Schema.decodeUnknownSync(memberRosterRowSchema);

const decodeMainCharacterRow = Schema.decodeUnknownSync(mainCharacterRowSchema);

export interface MemberAliasRow {
  readonly id: string;
  readonly name: string;
}

export interface RosterSnapshot {
  readonly id: string;
  readonly rank: string;
  readonly founding: number;
  readonly duties: string;
}

export interface CharacterSnapshot {
  readonly id: number;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
}

export type RosterOwnerChange =
  | {
    readonly kind: "member_create";
    readonly id: string;
    readonly displayName: string;
    readonly officer: string;
    readonly now: string;
  }
  | {
    readonly kind: "rank";
    readonly before: RosterSnapshot;
    readonly rank: string;
    readonly founding: number;
    readonly officer: string;
    readonly now: string;
  }
  | {
    readonly kind: "duty";
    readonly before: RosterSnapshot;
    readonly duties: string;
  }
  | {
    readonly kind: "character";
    readonly before: RosterSnapshot;
    readonly prior: CharacterSnapshot;
    readonly next: CharacterSnapshot;
  };

export interface CommitRosterChangeInput {
  readonly message: string;
  readonly step: number;
  readonly writer: JournalWriter;
  readonly updatedAt: string;
  readonly change: RosterOwnerChange;
}

export type CommitRosterChangeResult = "committed" | "not_applied" | "batch_required";

export class AdminPlanStore extends Context.Service<AdminPlanStore, {
  readonly supportsBatch: boolean;
  readonly listMemberAliases: () => Effect.Effect<readonly MemberAliasRow[], D1Failed>;
  readonly readActiveMemberRank: (id: string) => Effect.Effect<string | null, D1Failed>;
  readonly readMemberRoster: (id: string) => Effect.Effect<MemberRosterLookup | null, D1Failed>;
  readonly listActiveMainCharacters: (memberId: string) => Effect.Effect<readonly Effect.Effect<MainCharacterRow, D1Failed>[], D1Failed>;
  readonly hasRoleOverride: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly memberExists: (id: string) => Effect.Effect<boolean, D1Failed>;
  readonly readActiveMemberRoster: (id: string) => Effect.Effect<ActiveMemberRosterRow | null, D1Failed>;
  readonly commitRosterChange: (input: CommitRosterChangeInput) => Effect.Effect<CommitRosterChangeResult, D1Failed>;
}>()("tiger/bot/AdminPlanStore") {
  static layer(db: D1Database): Layer.Layer<AdminPlanStore> {
    return Layer.succeed(AdminPlanStore, AdminPlanStore.of({
      supportsBatch: db.batch !== undefined,
      listMemberAliases: () => tryD1("admin-plan.listMemberAliases", async () =>
        (await db.prepare(`SELECT id, display_name AS name FROM members WHERE left_at IS NULL
    UNION ALL SELECT member_id, first_name || ' ' || last_name FROM characters WHERE archived_at IS NULL AND member_id IN (SELECT id FROM members WHERE left_at IS NULL)`).all<MemberAliasRow>()).results),
      readActiveMemberRank: id => tryD1("admin-plan.readActiveMemberRank", async () =>
        (await db.prepare(READ_ACTIVE_MEMBER_RANK_SQL).bind(id).first<{ readonly rank: string }>())?.rank ?? null),
      readMemberRoster: id => Effect.flatMap(
        tryD1("admin-plan.readMemberRoster", () =>
          db.prepare("SELECT id, display_name, rank, founding, duties, left_at FROM members WHERE id = ?").bind(id).first()),
        raw => {
          if (raw === null) return Effect.succeed<MemberRosterLookup | null>(null);

          if (Option.isSome(decodeDepartedRosterRowOption(raw))) {
            return Effect.succeed<MemberRosterLookup>({ status: "departed" });
          }

          return tryD1Sync("discord-admin-plan.decodeRoster", () => ({
            status: "active" as const,
            row: decodeMemberRosterRow(raw),
          }));
        },
      ),
      listActiveMainCharacters: memberId => Effect.map(
        tryD1("admin-plan.listActiveMainCharacters", async () =>
          (await db.prepare("SELECT id, class, spec, role FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL").bind(memberId).all()).results),
        rows => rows.map(row => tryD1Sync("discord-admin-plan.decodeMainCharacter", () => decodeMainCharacterRow(row))),
      ),
      hasRoleOverride: memberId => tryD1("admin-plan.hasRoleOverride", async () =>
        await db.prepare("SELECT 1 FROM member_discord_role_overrides WHERE member_id = ? LIMIT 1").bind(memberId).first() !== null),
      memberExists: id => tryD1("admin-plan.memberExists", async () =>
        await db.prepare("SELECT 1 FROM members WHERE id = ?").bind(id).first() !== null),
      readActiveMemberRoster: id => Effect.flatMap(
        tryD1("admin-plan.readActiveMemberRoster", () =>
          db.prepare("SELECT id, display_name, rank, founding, duties FROM members WHERE id = ? AND left_at IS NULL").bind(id).first()),
        raw => raw === null
          ? Effect.succeed<ActiveMemberRosterRow | null>(null)
          : tryD1Sync("discord-admin-plan.decodeRoster", () => decodeActiveMemberRosterRow(raw)),
      ),
      commitRosterChange: input => {
        if (db.batch === undefined) return Effect.succeed("batch_required");
        const batch = db.batch.bind(db);

        return tryD1("admin-plan.commitRosterChange", async () => {
          const held = heldWhere(input.writer);

          const update = Match.value(input.change).pipe(
            Match.discriminatorsExhaustive("kind")({
              member_create: current => db.prepare(`INSERT INTO members (id, display_name, rank, founding, duties, rank_set_by, rank_set_at, joined_at)
              SELECT ?, ?, 'member', 0, '[]', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM members WHERE id = ?) AND ${held.sql}`)
                .bind(current.id, current.displayName, current.officer, current.now, current.now, current.id, ...held.binds),
              rank: current => db.prepare(`UPDATE members SET rank = ?, founding = ?, rank_set_by = ?, rank_set_at = ? WHERE id = ? AND rank = ? AND founding = ? AND duties = ? AND left_at IS NULL AND ${held.sql}`)
                .bind(current.rank, current.founding, current.officer, current.now, current.before.id, current.before.rank, current.before.founding, current.before.duties, ...held.binds),
              duty: current => db.prepare(`UPDATE members SET duties = ? WHERE id = ? AND rank = ? AND founding = ? AND duties = ? AND left_at IS NULL AND ${held.sql}`)
                .bind(current.duties, current.before.id, current.before.rank, current.before.founding, current.before.duties, ...held.binds),
              character: current => db.prepare(`UPDATE characters SET class = ?, spec = ?, role = ?
                WHERE id = ? AND member_id = ? AND is_main = 1 AND archived_at IS NULL AND class = ? AND spec = ? AND role = ?
                AND NOT EXISTS (SELECT 1 FROM member_discord_role_overrides WHERE member_id = characters.member_id)
                AND NOT EXISTS (SELECT 1 FROM characters AS other WHERE other.member_id = ? AND other.is_main = 1 AND other.archived_at IS NULL AND other.id <> ?)
                AND EXISTS (SELECT 1 FROM members WHERE id = ? AND rank = ? AND founding = ? AND duties = ? AND left_at IS NULL)
                AND ${held.sql}`).bind(
                current.next.class,
                current.next.spec,
                current.next.role,
                current.prior.id,
                current.before.id,
                current.prior.class,
                current.prior.spec,
                current.prior.role,
                current.before.id,
                current.prior.id,
                current.before.id,
                current.before.rank,
                current.before.founding,
                current.before.duties,
                ...held.binds,
              ),
            }),
          );

          const results = await batch([
            update,
            db.prepare("UPDATE discord_admin_steps SET state = 'done' WHERE message_id = ? AND step = ? AND changes() = 1").bind(input.message, input.step),
            prepareCommitOwnerEffectStatement(db, {
              message: input.message,
              step: input.step,
              updatedAt: input.updatedAt,
              writer: input.writer,
            }),
          ]);

          return results[2]?.meta.changes === 1 ? "committed" : "not_applied";
        });
      },
    }));
  }
}
