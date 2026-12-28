import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";

export interface OwnedCharacterName {
  readonly firstName: string;
  readonly lastName: string;
}

export interface ActiveMainRow {
  readonly id: number;
  readonly name: string;
}

export interface ActiveCharacterRow {
  readonly id: number;
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
  readonly is_main: number;
}

const ACTIVE_SELECT = "SELECT id, first_name, last_name, class, spec, role, is_main FROM characters WHERE member_id = ? AND archived_at IS NULL";

export class CharacterStore extends Context.Service<CharacterStore, {
  readonly readOwnedCharacterNames: (memberId: string) => Effect.Effect<readonly OwnedCharacterName[], D1Failed>;
  readonly readActiveMain: (memberId: string) => Effect.Effect<ActiveMainRow | null, D1Failed>;
  readonly readActiveCharacter: (memberId: string, id: number) => Effect.Effect<ActiveCharacterRow | null, D1Failed>;
  readonly listActiveCharacters: (memberId: string) => Effect.Effect<readonly ActiveCharacterRow[], D1Failed>;
}>()("tiger/bot/CharacterStore") {
  static layer(db: D1Database): Layer.Layer<CharacterStore> {
    return Layer.succeed(CharacterStore, CharacterStore.of({
      readOwnedCharacterNames: memberId => tryD1("character.readOwnedCharacterNames", async () => {
        const rows = await db.prepare("SELECT first_name AS firstName, last_name AS lastName FROM characters WHERE member_id = ? ORDER BY archived_at IS NOT NULL, id")
          .bind(memberId).all<OwnedCharacterName>();

        return rows.results;
      }),

      readActiveMain: memberId => tryD1("character.readActiveMain", () =>
        db.prepare("SELECT id, first_name || ' ' || last_name AS name FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL")
          .bind(memberId).first<ActiveMainRow>()),

      readActiveCharacter: (memberId, id) => tryD1("character.readActiveCharacter", () =>
        db.prepare(`${ACTIVE_SELECT} AND id = ?`).bind(memberId, id).first<ActiveCharacterRow>()),

      listActiveCharacters: memberId => tryD1("character.listActiveCharacters", async () => {
        const rows = await db.prepare(`${ACTIVE_SELECT} ORDER BY id`).bind(memberId).all<ActiveCharacterRow>();

        return rows.results;
      }),
    }));
  }
}
