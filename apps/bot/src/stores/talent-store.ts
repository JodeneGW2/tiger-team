import { CHARACTER_CLASSES, treeSpec } from "@tiger/core/character-classes";
import type { D1Database } from "@tiger/core/d1-types";
import { strictFields } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CraftStore, type CraftCharacterResolver } from "./craft-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";
import { liveMemberKeySql, MemberKeyStore, type MemberUpdateKey } from "./member-key-store.ts";
import { RosterNameStore, type SeenCharacter } from "./roster-name-store.ts";

const MAX_FUTURE_SECONDS = 300;

const MAX_POINTS = 70;

const treeSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[\p{L}\p{M}][\p{L}\p{M} '-]{0,31}$/u)),
  points: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(MAX_POINTS)),
});

const groupSchema = Schema.Struct({
  group: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(2)),
  trees: Schema.Array(treeSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
});

const observationSchema = Schema.Struct({
  character: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48)),
  class: Schema.Literals(CHARACTER_CLASSES),
  scanned_at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000_000_000), Schema.isLessThanOrEqualTo(4_000_000_000)),
  active_group: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(2)),
  groups: Schema.Array(groupSchema).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
}).check(Schema.makeFilter(row => row.groups.every((group, index) => group.group === index + 1)
  && row.active_group <= row.groups.length
  && row.groups.every(group => new Set(group.trees.map(tree => tree.name)).size === group.trees.length)));

const storedGroups = Schema.Array(groupSchema).check(Schema.isMinLength(1), Schema.isMaxLength(2));

const decodeObservation = Schema.decodeUnknownOption(observationSchema, strictFields);

const decodeStoredGroups = Schema.decodeUnknownSync(storedGroups, strictFields);

type Observation = typeof observationSchema.Type;

export type TalentGroup = typeof groupSchema.Type;

export type TalentTree = typeof treeSchema.Type;

export interface CharacterTalents {
  readonly className: string;
  readonly scannedAt: number;
  readonly activeGroup: number;
  readonly groups: readonly TalentGroup[];
}

export type TalentResult = { readonly index: number } & (
  | { readonly status: "applied" | "duplicate" | "superseded" }
  | { readonly status: "rejected"; readonly reason: "invalid_content" | "future_scan" | "unregistered" | "not_owned" }
);

interface TalentRow {
  readonly class: string;
  readonly scanned_at: number;
  readonly active_group: number;
  readonly groups: string;
}

export function readTalentRow(row: { readonly class: string; readonly scanned_at: number; readonly active_group: number; readonly groups: string }): CharacterTalents | null {
  let groups: typeof storedGroups.Type;

  try {
    groups = decodeStoredGroups(JSON.parse(row.groups));
  } catch {
    return null;
  }

  return { className: row.class, scannedAt: row.scanned_at, activeGroup: row.active_group, groups };
}

type Kept = { readonly status: "applied" | "duplicate" | "superseded" } | { readonly status: "rejected"; readonly reason: "not_owned" };

const READ_ROW = "SELECT class, scanned_at, active_group, groups FROM character_talents WHERE character_id = ?";

export class TalentStore extends Context.Service<TalentStore, {
  readonly applyMember: (key: MemberUpdateKey, observations: readonly unknown[], nowSeconds: number, receivedAt: string) => Effect.Effect<readonly TalentResult[] | null, D1Failed>;
  readonly forCharacters: (ids: readonly number[]) => Effect.Effect<ReadonlyMap<number, CharacterTalents>, D1Failed>;
}>()("tiger/bot/TalentStore") {
  static layer(db: D1Database): Layer.Layer<TalentStore, never, MemberKeyStore | RosterNameStore | CraftStore> {
    return Layer.effect(TalentStore, Effect.gen(function* () {
      const memberKey = yield* MemberKeyStore;
      const rosterNames = yield* RosterNameStore;
      const crafts = yield* CraftStore;

      const keep = (key: MemberUpdateKey, characterId: number, row: Observation, receivedAt: string): Effect.Effect<Kept | null, D1Failed> =>
        Effect.gen(function* () {
          const groups = JSON.stringify(row.groups.map(group => ({ group: group.group, trees: group.trees.map(tree => ({ name: tree.name, points: tree.points })) })));
          const saved = yield* tryD1("talent.applyMember", () => db.prepare(READ_ROW).bind(characterId).first<TalentRow>());
          const sameAs = (other: TalentRow | null) => other !== null && other.class === row.class && other.active_group === row.active_group && other.groups === groups;
          const same = sameAs(saved);

          if (saved !== null && saved.scanned_at > row.scanned_at) return { status: "superseded" as const };

          if (saved !== null && saved.scanned_at === row.scanned_at) return { status: same ? "duplicate" as const : "superseded" as const };

          const written = yield* tryD1("talent.applyMember", () => db.prepare(`INSERT INTO character_talents (character_id, class, scanned_at, active_group, groups, received_at)
      SELECT c.id, ?2, ?3, ?4, ?5, ?6 FROM characters c JOIN members m ON m.id = c.member_id
      WHERE c.id = ?1 AND c.member_id = ?7 AND c.archived_at IS NULL AND m.left_at IS NULL AND ${liveMemberKeySql(8, 7)}
      ON CONFLICT (character_id) DO UPDATE SET class = excluded.class, scanned_at = excluded.scanned_at,
        active_group = excluded.active_group, groups = excluded.groups, received_at = excluded.received_at
      WHERE excluded.scanned_at > character_talents.scanned_at`)
            .bind(characterId, row.class, row.scanned_at, row.active_group, groups, receivedAt, key.memberId, key.keyHash).run());

          if (written.meta.changes > 0) return { status: "applied" as const };

          if (!(yield* memberKey.isLive(key))) return null;
          const latest = yield* tryD1("talent.applyMember", () => db.prepare(READ_ROW).bind(characterId).first<TalentRow>());

          if (latest !== null && latest.scanned_at === row.scanned_at && sameAs(latest)) return { status: "duplicate" as const };

          return latest !== null && latest.scanned_at >= row.scanned_at ? { status: "superseded" as const } : { status: "rejected" as const, reason: "not_owned" as const };
        });

      const decide = (
        key: MemberUpdateKey,
        row: Observation,
        nowSeconds: number,
        receivedAt: string,
        resolve: CraftCharacterResolver,
      ): Effect.Effect<Kept | { readonly status: "rejected"; readonly reason: "future_scan" | "unregistered" } | null, D1Failed> => {
        if (row.scanned_at > nowSeconds + MAX_FUTURE_SECONDS) return Effect.succeed({ status: "rejected" as const, reason: "future_scan" as const });
        const character = resolve(row.character);

        if (character === null) return Effect.succeed({ status: "rejected" as const, reason: "unregistered" as const });

        return character.memberId === key.memberId
          ? keep(key, character.id, row, receivedAt)
          : Effect.succeed({ status: "rejected" as const, reason: "not_owned" as const });
      };

      return TalentStore.of({
        applyMember: (key, observations, nowSeconds, receivedAt) => Effect.gen(function* () {
          if (!(yield* memberKey.isLive(key))) return null;
          const resolve = yield* crafts.characters();
          const results: TalentResult[] = [];
          const seen: SeenCharacter[] = [];

          for (const [index, raw] of observations.entries()) {
            const parsed = decodeObservation(raw);

            if (Option.isNone(parsed)) {
              results.push({ index, status: "rejected", reason: "invalid_content" });
              continue;
            }

            const row = parsed.value;
            const outcome = yield* decide(key, row, nowSeconds, receivedAt, resolve);

            if (outcome === null) return null;

            if (outcome.status !== "rejected" || outcome.reason === "unregistered") seen.push({ name: row.character, className: row.class });
            results.push({ index, ...outcome });
          }

          return (yield* rosterNames.observeMemberRosterNames(key, seen, receivedAt)) ? results : null;
        }),

        forCharacters: ids => {
          if (ids.length === 0) return Effect.succeed(new Map());

          return tryD1("talent.forCharacters", async () => {
            const found = new Map<number, CharacterTalents>();

            const rows = await db.prepare(`SELECT character_id, class, scanned_at, active_group, groups FROM character_talents WHERE character_id IN (SELECT value FROM json_each(?))`)
              .bind(JSON.stringify(ids)).all<TalentRow & { readonly character_id: number }>();

            for (const row of rows.results) {
              const talents = readTalentRow(row);

              if (talents !== null) found.set(row.character_id, talents);
            }

            return found;
          });
        },
      });
    }));
  }
}

function topTree(trees: readonly TalentTree[]): TalentTree | null {
  const top = Math.max(...trees.map(tree => tree.points));
  const leaders = trees.filter(tree => tree.points === top);

  return top > 0 && leaders.length === 1 ? leaders[0] ?? null : null;
}

export function groupSpec(className: string, trees: readonly TalentTree[]): string | null {
  const tree = topTree(trees);

  return tree === null ? null : treeSpec(className, tree.name) ?? tree.name.toLowerCase();
}

function title(value: string): string {
  return value.replace(/(^|\s)(\p{L})/gu, (_, space: string, letter: string) => `${space}${letter.toUpperCase()}`);
}

function groupText(className: string, group: TalentGroup): string {
  const points = group.trees.map(tree => tree.points).join("/");
  const spec = groupSpec(className, group.trees);

  return spec === null ? points : `${title(spec)} ${points}`;
}

export interface TalentView {
  readonly text: string;
  readonly activeSpec: string | null;
  readonly specDiffers: boolean;
  readonly classDiffers: boolean;
}

export function talentView(character: { readonly className: string; readonly spec: string }, talents: CharacterTalents): TalentView {
  const ordered = [...talents.groups].sort((a, b) => Number(b.group === talents.activeGroup) - Number(a.group === talents.activeGroup) || a.group - b.group);
  const active = talents.groups.find(group => group.group === talents.activeGroup);
  const activeSpec = active === undefined ? null : groupSpec(talents.className, active.trees);

  const text = ordered.map(group => `${groupText(talents.className, group)}${group.group === talents.activeGroup ? " (active)" : ""}`).join(" · ");

  return {
    text,
    activeSpec,
    specDiffers: activeSpec !== null && character.spec !== "" && character.spec.toLowerCase() !== activeSpec,
    classDiffers: talents.className !== character.className.toLowerCase(),
  };
}

export function talentLine(character: { readonly className: string; readonly spec: string }, talents: CharacterTalents | undefined): string | null {
  if (talents === undefined) return null;
  const view = talentView(character, talents);
  const notes: string[] = [];

  if (view.classDiffers) notes.push(`The addon saw a ${title(talents.className)}, not a ${title(character.className)}.`);

  if (view.specDiffers && view.activeSpec !== null) notes.push(`Differs from your /me spec (${title(character.spec)}): the active spec is ${title(view.activeSpec)}. Loot still uses your /me spec.`);

  return [`Addon specs: ${view.text}`, ...notes].join(" ");
}

export function publicTalents(talents: CharacterTalents): { spec: string | null; points: number[]; active: boolean }[] {
  return talents.groups.map(group => ({ spec: groupSpec(talents.className, group.trees), points: group.trees.map(tree => tree.points), active: group.group === talents.activeGroup }));
}
