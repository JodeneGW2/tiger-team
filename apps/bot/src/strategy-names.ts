import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { StrategyJson } from "@tiger/core/boss-strategy";
import type { D1Failed } from "./stores/d1.ts";
import { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import { foldName } from "@tiger/core/name-fold";

export interface RosterName {
  readonly first: string;
  readonly last: string;
  readonly className?: string;
}

export function readRosterNames(): Effect.Effect<readonly RosterName[], D1Failed, StrategyAccessStore> {
  return Effect.map(
    Effect.flatMap(StrategyAccessStore, store => store.listActiveCharacterNames()),
    rows => rows.map(row => ({ first: row.first_name, last: row.last_name, className: row.class.trim().toLowerCase() })),
  );
}

export interface StrategyNames {
  readonly shorten: (value: string) => string;
  readonly expand: (value: string, fits: (expanded: string) => boolean) => string;
  readonly shared: ReadonlySet<string>;
  readonly owners: ReadonlySet<string>;
  readonly classOf: (owner: string) => string | undefined;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function matcher(names: readonly string[]): RegExp | null {
  if (names.length === 0) return null;
  const sorted = [...names].sort((left, right) => right.length - left.length);

  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])(?:${sorted.map(escapeRegExp).join("|")})(?![\\p{L}\\p{M}\\p{N}_])`, "giu");
}

export function strategyNames(roster: readonly RosterName[]): StrategyNames {
  const fulls = new Map<string, Set<string>>();

  for (const character of roster) fulls.set(foldName(character.first), (fulls.get(foldName(character.first)) ?? new Set()).add(foldName(`${character.first} ${character.last}`)));
  const shared = new Set<string>();

  for (const [key, names] of fulls) if (names.size > 1) shared.add(key);
  const full = new Map<string, string>();
  const firsts = new Map<string, string>();
  const owners = new Set<string>();
  const classes = new Map<string, string>();

  for (const character of roster) {
    const isShared = shared.has(foldName(character.first));
    const owner = foldName(isShared ? `${character.first} ${character.last}` : character.first);

    if (character.className !== undefined && !classes.has(owner)) classes.set(owner, character.className);

    owners.add(owner);

    if (!isShared) {
      full.set(`${character.first} ${character.last}`.normalize("NFC").toLowerCase(), character.first);
      const first = character.first.normalize("NFC").toLowerCase();

      if (!firsts.has(first)) firsts.set(first, `${character.first} ${character.last}`.normalize("NFC"));
    }
  }

  const shorten = matcher([...full.keys()]);
  const expand = matcher([...full.keys(), ...firsts.keys()]);

  return {
    shorten: value => shorten === null ? value : value.normalize("NFC").replace(shorten, match => full.get(match.toLowerCase()) ?? match),
    expand: (value, fits) => {
      if (expand === null) return value;
      const text = value.normalize("NFC");
      const expanded = text.replace(expand, match => (full.has(match.toLowerCase()) ? match : firsts.get(match.toLowerCase()) ?? match));

      return expanded !== text && fits(expanded) ? expanded : value;
    },
    shared,
    owners,
    classOf: owner => classes.get(foldName(owner)),
  };
}

export const strategyContentSchema = Schema.Record(Schema.String, Schema.Json);

const ownerFields = looseStruct({
  summary: Schema.optional(Schema.String),
  phases: Schema.optional(Schema.Array(looseStruct({ lines: Schema.Array(Schema.String) }))),
  cooldowns: Schema.optional(Schema.Array(looseStruct({ player: Schema.String }))),
});

const decodeOwnerFieldsOption = Schema.decodeUnknownOption(ownerFields);

const decodeStrategyContent = Schema.decodeUnknownSync(strategyContentSchema);

export function shortenOwners(content: Readonly<Record<string, StrategyJson>>, names: StrategyNames): Readonly<Record<string, StrategyJson>> {
  const found = decodeOwnerFieldsOption(content);

  if (Option.isNone(found)) return content;
  const { summary, phases, cooldowns } = found.value;

  const next = { ...found.value };

  if (summary !== undefined) next.summary = names.shorten(summary);

  if (phases !== undefined) next.phases = phases.map(phase => ({ ...phase, lines: phase.lines.map(line => names.shorten(line)) }));

  if (cooldowns !== undefined) next.cooldowns = cooldowns.map(cooldown => ({ ...cooldown, player: names.shorten(cooldown.player) }));

  return decodeStrategyContent(next);
}
