import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { foldName, validName } from "@tiger/core/name-fold";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { D1Failed, tryD1 } from "./d1.ts";
import {
  GUILD_NAME,
  GUILD_ROSTER_MAX_AGE_SECONDS,
  guildRosterEventSchema,
  liveMemberKey,
  liveMemberKeySql,
  MemberKeyStore,
  runMemberWrites,
  TRUSTED_GUILD_SCAN,
  type MemberUpdateKey,
} from "./member-key-store.ts";

export class RosterNameStoreError extends Data.TaggedError("RosterNameStoreError")<{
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
    cause: new RosterNameStoreError({ operation, reason }),
  }));
}

export interface SeenCharacter {
  readonly name: string;
  readonly className?: string;
}

interface RosterCharacter {
  readonly id: number;
  readonly memberId: string;
  readonly first: string;
  readonly last: string;
  readonly className: string;
}

export interface ActiveNicknameCharacter {
  readonly memberId: string;
  readonly first: string;
  readonly last: string;
  readonly className: string;
  readonly isMain: number;
}

export interface SeenName {
  readonly memberId: string;
  readonly key: string;
  readonly name: string;
  readonly className: string | null;
}

interface Rename {
  readonly from: Pick<RosterCharacter, "id" | "first" | "last">;
  readonly first: string;
  readonly last: string;
  readonly via: "addon" | "guild roster";
}

export interface GameNames {
  readonly names: ReadonlyMap<string, string | null>;
}

export type GameNamesSnapshot = GameNames & { readonly eventId: string };

export interface NicknameEvidence {
  readonly characters: readonly ActiveNicknameCharacter[];
  readonly seen: readonly SeenName[];
  readonly roster: GameNamesSnapshot | null;
}

export interface NicknameCheckEvidence {
  readonly characters: readonly ActiveNicknameCharacter[];
  readonly reports: readonly SeenName[];
  readonly scanEventId: string | undefined;
}

const decodeGuildRoster = Schema.decodeUnknownOption(guildRosterEventSchema);

export function inGame(game: GameNames, character: Pick<RosterCharacter, "first" | "last">): boolean {
  return game.names.has(keyOf(character)) || game.names.has(foldName(character.first));
}

const ACTIVE_ROSTER = `SELECT c.id, c.member_id AS memberId, c.first_name AS first, c.last_name AS last,
  lower(trim(c.class)) AS className FROM characters c JOIN members m ON m.id = c.member_id
  WHERE c.archived_at IS NULL AND m.left_at IS NULL ORDER BY m.display_name, c.is_main DESC, c.id`;

export const ACTIVE_NAME_REPORTS = `FROM addon_seen_characters s JOIN members m ON m.id = s.member_id WHERE m.left_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM characters c WHERE c.member_id = s.member_id AND c.archived_at IS NOT NULL
    AND c.first_name || ' ' || c.last_name = s.name)`;

const SEEN = "SELECT member_id AS memberId, name_key AS key, name, class AS className FROM addon_seen_characters";

const CHARACTERS = "SELECT member_id AS memberId, first_name AS first, last_name AS last, archived_at IS NOT NULL AS archived FROM characters";

const NICKNAME_CHARACTERS = `SELECT c.member_id AS memberId, c.first_name AS first, c.last_name AS last, lower(trim(c.class)) AS className, c.is_main AS isMain
  FROM characters c JOIN members m ON m.id = c.member_id WHERE c.archived_at IS NULL AND m.left_at IS NULL`;

const NICKNAME_SEEN = `SELECT s.member_id AS memberId, s.name_key AS key, s.name, s.class AS className
  ${ACTIVE_NAME_REPORTS}`;

const RENAMES_PER_BATCH = 25;

function keyOf(character: Pick<RosterCharacter, "first" | "last">): string {
  return foldName(`${character.first} ${character.last}`);
}

function twoParts(name: string): readonly [string, string] | null {
  const parts = name.split(" ");

  return parts.length === 2 && parts.every(part => validName(part) && /^\p{Lu}\p{Ll}/u.test(part)) ? [parts[0] ?? "", parts[1] ?? ""] : null;
}

function placedBy<C extends Pick<RosterCharacter, "first" | "last">>(seen: Pick<SeenName, "key">, mine: readonly C[]): readonly C[] {
  const full = mine.filter(character => keyOf(character) === seen.key);

  if (full.length > 0 || seen.key.includes(" ")) return full;
  const byFirst = mine.filter(character => foldName(character.first) === seen.key);

  return byFirst.length === 1 ? byFirst : [];
}

function match<C extends Pick<RosterCharacter, "id" | "first" | "last">, S extends Pick<SeenName, "key">>(mine: readonly C[], seen: readonly S[]) {
  const placed = seen.map(row => ({ row, hit: placedBy(row, mine) }));

  return {
    placed,
    unplaced: placed.flatMap(({ row, hit }) => hit.length === 0 ? [row] : []),
  };
}

export function planRosterRenames(
  mine: readonly Pick<RosterCharacter, "id" | "first" | "last" | "className">[],
  seen: readonly Pick<SeenName, "key" | "name" | "className">[],
  guild: readonly Pick<RosterCharacter, "id" | "first" | "last">[],
  game: GameNames | null = null,
): readonly Rename[] {
  const { placed, unplaced } = match(mine, seen);
  const renames = new Map<number, Rename>();

  const take = (rename: Rename) => {
    const name = `${rename.first} ${rename.last}`;
    const key = foldName(name);
    const report = seen.find(row => row.key === key);

    if (guild.some(other => other.id !== rename.from.id && keyOf(other) === key)) return;

    if (game?.names.has(key) && game.names.get(key) !== name) return;

    if (report && report.name !== name) return;

    if (report?.className != null && report.className !== mine.find(row => row.id === rename.from.id)?.className) return;

    if (!renames.has(rename.from.id)) renames.set(rename.from.id, rename);
  };

  const guildAlone = (character: Pick<RosterCharacter, "id">, first: string, key: string | null) =>
    !guild.some(other => other.id !== character.id && (foldName(other.first) === foldName(first) || (key !== null && keyOf(other) === key)));

  const namedByOther = (character: Pick<RosterCharacter, "id" | "first" | "last">) =>
    placed.some(({ row, hit }) => hit.some(other => other.id === character.id) && row.key !== keyOf(character));

  for (const { row, hit: [character, ...more] } of placed) {
    const parts = twoParts(row.name);

    if (character !== undefined && more.length === 0 && parts !== null && row.key.includes(" ") && `${character.first} ${character.last}` !== parts.join(" ")) {
      take({ from: character, first: parts[0], last: parts[1], via: "addon" });
    }
  }

  for (const character of game === null ? [] : mine) {
    const key = keyOf(character);
    const parts = twoParts(game?.names.get(key) ?? "");

    if (parts !== null && key.includes(" ") && `${character.first} ${character.last}` !== parts.join(" ") && guild.filter(other => keyOf(other) === key).length === 1) {
      take({ from: character, first: parts[0], last: parts[1], via: "guild roster" });
    }
  }

  for (const character of mine) {
    if (character.last.trim() !== "") continue;
    const first = foldName(character.first);
    const full = new Map<string, { readonly parts: readonly [string, string] | null; readonly via: Rename["via"] }>();

    for (const row of seen) {
      if (row.key.startsWith(`${first} `)) full.set(row.key, { parts: twoParts(row.name), via: "addon" });
    }

    for (const [key, text] of game?.names ?? []) {
      if (key.startsWith(`${first} `) && !full.has(key)) full.set(key, { parts: twoParts(text ?? ""), via: "guild roster" });
    }

    const [only, ...rest] = [...full.values()];

    if (only?.parts && rest.length === 0 && (only.via === "addon" || game?.names.has(first) !== true) && guildAlone(character, first, null)) {
      take({ from: character, first: only.parts[0], last: only.parts[1], via: only.via });
    }
  }

  for (const row of game === null ? [] : unplaced) {
    const parts = twoParts(row.name);
    const first = parts === null ? "" : foldName(parts[0]);
    const [candidate, ...others] = mine.filter(character => character.last.trim() !== "" && foldName(character.first) === first);
    const rivals = unplaced.filter(other => other !== row && other.key.startsWith(`${first} `));

    if (
      parts !== null && game !== null && (game.names.get(row.key) ?? "") !== "" && candidate !== undefined && others.length === 0 && rivals.length === 0
      && !namedByOther(candidate) && !inGame(game, candidate) && guildAlone(candidate, parts[0], row.key)
    ) {
      take({ from: candidate, first: parts[0], last: parts[1], via: "addon" });
    }
  }

  return withoutClashes([...renames.values()]);
}

function firstKey(rename: Pick<Rename, "first">): string {
  return foldName(rename.first);
}

export function withoutClashes(renames: readonly Rename[]): readonly Rename[] {
  const changes = (rename: Rename) => keyOf(rename.from) !== keyOf(rename);

  return renames.filter(rename => !renames.some(other => other.from.id !== rename.from.id && firstKey(other) === firstKey(rename) && (changes(rename) || changes(other))));
}

function plain(text: string): string {
  return text.replace(/[\\`*_~|<>[\]()]/gu, "\\$&");
}

function renamedAt(start: number): string {
  return `EXISTS (SELECT 1 FROM characters WHERE id = ?${start} AND member_id = ?${start + 1} AND first_name = ?${start + 2} AND last_name = ?${start + 3} AND archived_at IS NULL)`;
}

function renameStatements(
  db: D1Database,
  memberId: string,
  rename: Rename,
  mine: readonly Pick<RosterCharacter, "id" | "first" | "last">[],
  now: string,
  scanId: string | null,
  game: GameNamesSnapshot | null,
  key: MemberUpdateKey | null,
): D1PreparedStatement[] {
  const { from, first, last, via } = rename;
  const keyHash = key === null ? [] : [key.keyHash];

  const statements = [
    db.prepare(`UPDATE characters SET first_name = ?1, last_name = ?2, qm_changed_by = ?4, qm_changed_at = ?9, qm_change_seq = characters.qm_change_seq + 1
      WHERE id = ?3 AND member_id = ?4 AND archived_at IS NULL AND first_name = ?5 AND last_name = ?6
      AND (SELECT event_id FROM guild_roster_scan WHERE id = 1) IS ?7
      AND NOT EXISTS (SELECT 1 ${ACTIVE_NAME_REPORTS} AND s.name_key = ?8 AND s.member_id <> ?4)
      AND NOT EXISTS (SELECT 1 FROM characters o JOIN members om ON om.id = o.member_id WHERE o.id != ?3 AND o.first_name = ?1 AND o.last_name = ?2
        AND (o.member_id = ?4 OR (o.archived_at IS NULL AND om.left_at IS NULL)))${key === null ? "" : ` AND ${liveMemberKeySql(10, 4)}`}`)
      .bind(first, last, from.id, memberId, from.first, from.last, scanId, keyOf(rename), now, ...keyHash),
    db.prepare(`INSERT OR IGNORE INTO bot_log_events (key, line, created_at) SELECT ?1, ?2, ?3 WHERE changes() = 1 AND EXISTS (SELECT 1 FROM characters WHERE id = ${from.id} AND is_main = 1)${key === null ? "" : ` AND ${liveMemberKeySql(4, 5)}`}`)
      .bind(`roster-name:${from.id}:${now}`, `• ${plain(`${from.first} ${from.last}`.trim())} is now ${plain(`${first} ${last}`)} (name from ${via === "addon" ? "the member's addon" : "the guild roster"}).`, now, ...(key === null ? [] : [key.keyHash, key.memberId])),
  ];

  const oldKey = keyOf(from);

  if (from.last.trim() !== "" && oldKey !== keyOf(rename) && !mine.some(other => other.id !== from.id && keyOf(other) === oldKey)) {
    statements.push(db.prepare(`DELETE FROM addon_seen_characters WHERE member_id = ?1 AND name_key = ?2 AND ${renamedAt(3)}${key === null ? "" : ` AND ${liveMemberKeySql(7, 1)}`}`)
      .bind(memberId, oldKey, from.id, memberId, first, last, ...keyHash));
  }

  if (game && (game.names.get(foldName(`${first} ${last}`)) ?? "") !== "") {
    statements.push(db.prepare(`UPDATE guild_roster_flags SET resolved_at = ?1, resolved_event_id = ?2, resolved_by = 'seen'
      WHERE member_id = ?3 AND resolved_at IS NULL AND EXISTS (SELECT 1 FROM guild_roster_scan WHERE id = 1 AND event_id = ?4) AND ${renamedAt(5)}${key === null ? "" : ` AND ${liveMemberKeySql(9, 3)}`}`)
      .bind(now, game.eventId, memberId, game.eventId, from.id, memberId, first, last, ...keyHash));
  }

  return statements;
}

async function queryGameNames(db: D1Database, now: string): Promise<GameNamesSnapshot | null> {
  const scan = await db.prepare(`SELECT e.payload, s.scan_at, s.event_id ${TRUSTED_GUILD_SCAN}`).first<{ readonly payload: string; readonly scan_at: number; readonly event_id: string }>();

  const age = Math.floor(Date.parse(now) / 1000) - (scan?.scan_at ?? 0);

  if (scan === null || age > GUILD_ROSTER_MAX_AGE_SECONDS || age < -300) return null;
  let event;

  try {
    event = decodeGuildRoster(JSON.parse(scan.payload));
  } catch {
    return null;
  }

  if (Option.isNone(event) || event.value.guild !== GUILD_NAME) return null;
  const names = new Map<string, string | null>();

  for (const name of event.value.names) {
    const key = foldName(name);
    names.set(key, names.has(key) ? null : name);
  }

  return { names, eventId: scan.event_id };
}

async function querySeen(db: D1Database, memberId: string | null): Promise<readonly SeenName[]> {
  const seen = (await db.prepare(`${SEEN} WHERE ? IS NULL OR member_id = ? ORDER BY member_id, name_key`).bind(memberId, memberId).all<SeenName>()).results;
  const characters = (await db.prepare(`${CHARACTERS} WHERE ? IS NULL OR member_id = ?`).bind(memberId, memberId).all<{ memberId: string; first: string; last: string; archived: number }>()).results;
  const keys = (archived: number) => new Set(characters.filter(row => row.archived === archived).map(row => `${row.memberId} ${keyOf(row)}`));
  const active = keys(0);
  const gone = new Set([...keys(1)].filter(key => !active.has(key)));

  return seen.filter(row => !gone.has(`${row.memberId} ${row.key}`));
}

export class RosterNameStore extends Context.Service<RosterNameStore, {
  readonly readGameNames: (now: string) => Effect.Effect<GameNamesSnapshot | null, D1Failed>;
  readonly reconcileRosterNames: (now: string) => Effect.Effect<string | null, D1Failed>;
  readonly observeMemberRosterNames: (key: MemberUpdateKey, characters: readonly SeenCharacter[], now: string) => Effect.Effect<boolean, D1Failed>;
  readonly loadNicknameEvidence: (now: string) => Effect.Effect<NicknameEvidence, D1Failed>;
  readonly readNicknameCheck: (memberId: string, first: string, now: string) => Effect.Effect<NicknameCheckEvidence, D1Failed>;
}>()("tiger/bot/RosterNameStore") {
  static layer(db: D1Database): Layer.Layer<RosterNameStore, never, MemberKeyStore> {
    return Layer.effect(RosterNameStore, Effect.gen(function* () {
      const memberKey = yield* MemberKeyStore;

      const fixNames = (key: MemberUpdateKey, now: string): Effect.Effect<boolean | undefined, D1Failed> =>
        tryD1("roster-name.observeMemberRosterNames", async () => {
          const roster = (await db.prepare(ACTIVE_ROSTER).all<RosterCharacter>()).results;
          const seen = await querySeen(db, key.memberId);
          const scanId = (await db.prepare("SELECT event_id FROM guild_roster_scan WHERE id = 1").first<{ readonly event_id: string }>())?.event_id ?? null;
          const game = await queryGameNames(db, now);
          const mine = roster.filter(row => row.memberId === key.memberId);

          return planRosterRenames(mine, seen, roster, game).flatMap(rename => renameStatements(db, key.memberId, rename, mine, now, scanId, game, key));
        }).pipe(
          Effect.flatMap(statements => statements.length === 0
            ? Effect.succeed(undefined)
            : runMemberWrites(db, key, statements, "roster-name.observeMemberRosterNames")),
        );

      return RosterNameStore.of({
        readGameNames: now => tryD1("roster-name.readGameNames", () => queryGameNames(db, now)),

        reconcileRosterNames: now => {
          if (db.batch === undefined) {
            return failStore("roster-name.reconcileRosterNames", "D1 batch is required for reported characters");
          }

          const executeBatch = db.batch.bind(db);

          return tryD1("roster-name.reconcileRosterNames", async () => {
            const game = await queryGameNames(db, now);

            if (game === null) return null;
            const roster = (await db.prepare(ACTIVE_ROSTER).all<RosterCharacter>()).results;
            const seen = await querySeen(db, null);
            const planned: { readonly memberId: string; readonly mine: readonly RosterCharacter[]; readonly rename: Rename }[] = [];

            for (const memberId of new Set(roster.map(row => row.memberId))) {
              const mine = roster.filter(row => row.memberId === memberId);

              for (const rename of planRosterRenames(mine, seen.filter(row => row.memberId === memberId), roster, game)) planned.push({ memberId, mine, rename });
            }

            const allowed = new Set(withoutClashes(planned.map(item => item.rename)));
            const groups = planned.flatMap(({ memberId, mine, rename }) => allowed.has(rename) ? [renameStatements(db, memberId, rename, mine, now, game.eventId, game, null)] : []);

            for (let start = 0; start < groups.length; start += RENAMES_PER_BATCH) await executeBatch(groups.slice(start, start + RENAMES_PER_BATCH).flat());

            return game.eventId;
          });
        },

        observeMemberRosterNames: (key, characters, now) => Effect.gen(function* () {
            if (db.batch === undefined) {
              return yield* failStore("roster-name.observeMemberRosterNames", "D1 batch is required for reported characters");
            }

            const rows = new Map<string, { name: string; className: string | null }>();

            for (const { name, className } of characters) {
              const text = name.replace(/\s+/gu, " ").trim();

              if (text !== "" && text.length <= 48 && !/\p{C}/u.test(text)) rows.set(foldName(text), { name: text, className: className ?? rows.get(foldName(text))?.className ?? null });
            }

            if (rows.size > 0) {
              const statements = yield* tryD1("roster-name.observeMemberRosterNames", async () =>
                [...rows].map(([nameKey, row]) => db.prepare(`INSERT INTO addon_seen_characters (member_id, name_key, name, class)
        SELECT ?2, ?3, ?4, ?5 WHERE ${liveMemberKey}
        ON CONFLICT (member_id, name_key) DO UPDATE SET name = excluded.name, class = COALESCE(excluded.class, addon_seen_characters.class)`)
                  .bind(key.keyHash, key.memberId, nameKey, row.name, row.className)),
              );

              if (!(yield* runMemberWrites(db, key, statements, "roster-name.observeMemberRosterNames"))) return false;

              return yield* fixNames(key, now);
            }

            return undefined;
          }).pipe(
            Effect.catch(() => Effect.sync(() => {
              console.warn(JSON.stringify({ event: "roster_names_failed", memberId: key.memberId }));

              return undefined;
            })),
            Effect.flatMap(live => live === undefined ? memberKey.isLive(key) : Effect.succeed(live)),
          ),

        loadNicknameEvidence: now => tryD1("roster-name.loadNicknameEvidence", async () => {
          const [characters, seen, scan] = await Promise.all([
            db.prepare(NICKNAME_CHARACTERS).all<ActiveNicknameCharacter>(),
            db.prepare(NICKNAME_SEEN).all<SeenName>(),
            queryGameNames(db, now),
          ]);

          return { characters: characters.results, seen: seen.results, roster: scan };
        }),

        readNicknameCheck: (memberId, first, now) => tryD1("roster-name.readNicknameCheck", async () => {
          const [characters, reports, scan] = await Promise.all([
            db.prepare(`${NICKNAME_CHARACTERS} AND (c.member_id = ? OR lower(c.first_name) = ? OR c.first_name GLOB '*[^A-Za-z]*')`).bind(memberId, first).all<ActiveNicknameCharacter>(),
            db.prepare(`${NICKNAME_SEEN} AND s.name_key LIKE ?`).bind(`${first} %`).all<SeenName>(),
            db.prepare(`SELECT s.event_id ${TRUSTED_GUILD_SCAN} AND s.scan_at BETWEEN unixepoch(?) - ? AND unixepoch(?) + 300`).bind(now, GUILD_ROSTER_MAX_AGE_SECONDS, now).first<{ event_id: string }>(),
          ]);

          return { characters: characters.results, reports: reports.results, scanEventId: scan?.event_id };
        }),
      });
    }));
  }
}
