import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import { CHARACTER_NAME } from "./prep-draft-store.ts";

export interface StrategyRaidSummaryRow {
  readonly instance: string;
  readonly title: string;
  readonly starts_at: string;
}

export interface StrategyCharacterNameRow {
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
}

export interface StrategyRaidRow {
  readonly id: number;
  readonly instance: string;
  readonly title: string;
  readonly starts_at: string;
  readonly ends_at: string;
}

export interface StrategySeatRow {
  readonly member_id: string;
  readonly character: string;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
  readonly left_at: string | null;
  readonly seat_character_id: number;
  readonly signup_state: string | null;
  readonly signup_character_id: number | null;
}

function makeStrategyAccessService(db: D1Database) {
  return {
    readRaidSummary: (raidId: number): Effect.Effect<StrategyRaidSummaryRow | null, D1Failed> =>
      tryD1("strategy-access.readRaidSummary", () =>
        db.prepare("SELECT instance, title, starts_at FROM raids WHERE id = ?").bind(raidId).first<StrategyRaidSummaryRow>(),
      ),

    listActiveCharacterNames: (): Effect.Effect<readonly StrategyCharacterNameRow[], D1Failed> =>
      tryD1("strategy-access.listActiveCharacterNames", async () => {
        const rows = await db.prepare("SELECT first_name, last_name, class FROM characters WHERE archived_at IS NULL ORDER BY is_main DESC, id")
          .all<StrategyCharacterNameRow>();

        return rows.results;
      }),

    readActiveRaid: (raidId: number): Effect.Effect<StrategyRaidRow | null, D1Failed> =>
      tryD1("strategy-access.readActiveRaid", () =>
        db.prepare("SELECT id, instance, title, starts_at, ends_at FROM raids WHERE id = ? AND status <> 'cancelled'")
          .bind(raidId).first<StrategyRaidRow>(),
      ),

    listConfirmedMainSeats: (proposalId: string): Effect.Effect<readonly StrategySeatRow[], D1Failed> =>
      tryD1("strategy-access.listConfirmedMainSeats", async () => {
        const rows = await db.prepare(`SELECT p.member_id, ${CHARACTER_NAME} AS character, c.class, c.spec, p.role, m.left_at,
            p.character_id AS seat_character_id, s.state AS signup_state, s.character_id AS signup_character_id
          FROM raid_roster_proposal_members AS p JOIN members AS m ON m.id = p.member_id
          LEFT JOIN signups AS s ON s.raid_id = p.raid_id AND s.member_id = p.member_id
          JOIN characters AS c ON c.id = p.character_id AND c.member_id = p.member_id AND c.archived_at IS NULL
          WHERE p.proposal_id = ? AND p.seat_kind = 'main' ORDER BY p.seat_order`).bind(proposalId).all<StrategySeatRow>();

        return rows.results;
      }),

    listAbsentMemberIds: (from: string, to: string): Effect.Effect<readonly string[], D1Failed> =>
      tryD1("strategy-access.listAbsentMemberIds", async () => {
        const away = await db.prepare("SELECT DISTINCT member_id FROM absences WHERE from_date <= ? AND to_date >= ?")
          .bind(to, from).all<{ readonly member_id: string }>();

        return away.results.map(row => row.member_id);
      }),
  };
}

export type StrategyAccessService = ReturnType<typeof makeStrategyAccessService>;

export class StrategyAccessStore extends Context.Service<StrategyAccessStore, StrategyAccessService>()("tiger/bot/StrategyAccessStore") {
  static layer(db: D1Database): Layer.Layer<StrategyAccessStore> {
    return Layer.succeed(StrategyAccessStore, StrategyAccessStore.of(makeStrategyAccessService(db)));
  }
}
