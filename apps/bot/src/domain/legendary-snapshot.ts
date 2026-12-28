import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { legendaryStatusAtFreeze, legendaryVersionAtFreeze, type LegendaryMembershipFact } from "@tiger/core/legendary-snapshot";
import { compareText, foldName } from "@tiger/core/name-fold";
import { QUALIFYING_RAIDS } from "@tiger/core/quartermaster";
import { positiveInt } from "@tiger/core/schema";
import { assignLegendaryPositions, readLegendaryPositions, resolveLegendarySeasonId } from "./legendary-positions.ts";
import type { ItemSeasonEntry } from "../stores/qm-items-store.ts";
import type { D1Failed } from "../stores/d1.ts";
import type { LegendaryPositionsStore, LegendaryPositionRow } from "../stores/legendary-positions-store.ts";
import { LegendarySnapshotStore, type FrozenFactRow } from "../stores/legendary-snapshot-store.ts";

export const MIN_CHAIN_WRITER_VERSION = "0.14.16";

export type LegendarySnapshotStores = LegendarySnapshotStore | LegendaryPositionsStore;

const candidateSchema = Schema.Struct({
  member_id: Schema.String,
  main: Schema.String,
  position: positiveInt,
  tier: Schema.Literals(["qualified", "recruit"]),
  eligible: Schema.Boolean,
  eligibility_reason: Schema.optional(Schema.String),
  interested: Schema.Boolean,
  holder: Schema.Boolean,
  unresolved: Schema.Boolean,
  last_change: Schema.optional(Schema.Struct({ kind: Schema.Literals(["main", "role"]), by: Schema.String, at: Schema.String })),
});

const roleSchema = Schema.Literals(["tank", "healer", "dps"]);

const itemID = positiveInt;

const versionSchema = Schema.Struct({
  classes: Schema.Array(Schema.String),
  roles: Schema.Array(roleSchema),
  components: Schema.Array(Schema.Struct({ item_id: itemID, quantity: itemID })),
});

const decodeVersion = Schema.decodeUnknownSync(versionSchema);

export function normalizeChainRole(role: string): "tank" | "healer" | "dps" {
  return role === "tank" || role === "healer" ? role : "dps";
}

export function normalizeChainClass(className: string): string {
  return className.toUpperCase().replaceAll(/[^A-Z]/gu, "");
}

export function readChainSettings(row: { readonly classes: string; readonly roles: string; readonly components: string }) {
  return decodeVersion({
    classes: JSON.parse(row.classes), roles: JSON.parse(row.roles), components: JSON.parse(row.components),
  });
}

const seasonStatusSchema = Schema.Literals(["open", "closed"]);

const frozenPrecursorByIdSchema = Schema.Union([
  Schema.Struct({ item_id: itemID, name: Schema.String, season_id: itemID, status: seasonStatusSchema }),
  Schema.Struct({ item_id: itemID, name: Schema.String, season_id: Schema.Null }),
]);

const frozenPrecursorByNameSchema = Schema.Struct({
  name: Schema.String,
  season_id: itemID,
  status: seasonStatusSchema,
});

const precursorSeasonsSchema = Schema.Struct({
  raid_season_id: Schema.NullOr(itemID),
  by_id: Schema.Array(frozenPrecursorByIdSchema),
  by_name: Schema.Array(frozenPrecursorByNameSchema),
});

export type PrecursorSeasons = typeof precursorSeasonsSchema.Type;

const wireChainSnapshotSchema = Schema.Struct({
  snapshot: Schema.Struct({ id: Schema.String, version: Schema.Literal(3) }),
  min_writer_version: Schema.String,
  chains: Schema.Array(Schema.Struct({
    id: itemID,
    name: Schema.String,
    version: itemID,
    precursor_id: itemID,
    possession_ids: Schema.Array(itemID),
    ...versionSchema.fields,
    candidates: Schema.Array(candidateSchema),
  })),
  unreported_raids: Schema.Array(itemID),
});

export const chainSnapshotSchema = Schema.Struct({
  ...wireChainSnapshotSchema.fields,
  precursor_seasons: Schema.optional(precursorSeasonsSchema),
});

export type WireChainSnapshot = typeof wireChainSnapshotSchema.Type;

export type ChainSnapshot = typeof chainSnapshotSchema.Type;

const BOUGH_ID = 266_151;

const BOUGH_NAME = "Twisted Bough of the World Tree";

export function wireChainSnapshot(chain: ChainSnapshot): WireChainSnapshot {
  return {
    snapshot: chain.snapshot,
    min_writer_version: chain.min_writer_version,
    chains: chain.chains,
    unreported_raids: chain.unreported_raids,
  };
}

function defaultPrecursorName(chain: { readonly precursor_id: number; readonly name: string }): string {
  return chain.precursor_id === BOUGH_ID ? BOUGH_NAME : chain.name;
}

export function applyFrozenPrecursorSeasons(
  live: readonly ItemSeasonEntry[],
  chains: ChainSnapshot["chains"],
  frozen: PrecursorSeasons,
  currentMissingNames: ReadonlyMap<number, string>,
): readonly ItemSeasonEntry[] {
  const precursorIds = new Set(chains.map(chain => chain.precursor_id));
  const frozenById = new Map(frozen.by_id.map(row => [row.item_id, row]));
  const frozenByName = new Map(frozen.by_name.map(row => [foldName(row.name), row]));
  const blockedNames = new Set<string>();
  const idEntries = new Map<number, number>();
  const nameEntries = new Map<string, { readonly name: string; readonly season_id: number }>();

  for (const entry of live) {
    if ("item_id" in entry) {
      if (!precursorIds.has(entry.item_id)) idEntries.set(entry.item_id, entry.season_id);
    } else {
      nameEntries.set(foldName(entry.name), entry);
    }
  }

  for (const chain of chains) {
    const row = frozenById.get(chain.precursor_id);

    if (row === undefined) continue;
    blockedNames.add(foldName(row.name));
    blockedNames.add(foldName(defaultPrecursorName(chain)));

    if (row.season_id !== null) idEntries.set(row.item_id, row.season_id);
  }

  for (const chain of chains) {
    if (frozenById.has(chain.precursor_id)) continue;
    const candidates = [currentMissingNames.get(chain.precursor_id), defaultPrecursorName(chain)];

    for (const candidate of candidates) {
      if (candidate === undefined) continue;
      const folded = foldName(candidate);

      if (blockedNames.has(folded)) continue;
      const mapped = frozenByName.get(folded);

      if (mapped !== undefined) nameEntries.set(folded, { name: mapped.name, season_id: mapped.season_id });
      else nameEntries.delete(folded);
    }
  }

  for (const folded of blockedNames) nameEntries.delete(folded);

  const ids: ItemSeasonEntry[] = [...idEntries.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([item_id, season_id]) => ({ item_id, season_id }));

  const names: ItemSeasonEntry[] = [...nameEntries.entries()]
    .toSorted(([leftKey, left], [rightKey, right]) => compareText(leftKey, rightKey) || compareText(left.name, right.name))
    .map(([, entry]) => entry);

  return [...ids, ...names];
}

export function toMembershipFact(fact: Omit<FrozenFactRow, "chain_id">, at: number): LegendaryMembershipFact | null {
  const base = { id: fact.id, at, by: fact.by };

  if (fact.kind === "holder_void" || fact.kind === "confirm_void") {
    if (fact.voids_id === null) return null;

    return fact.kind === "confirm_void"
      ? { ...base, kind: fact.kind, voidsId: fact.voids_id }
      : { ...base, kind: fact.kind, role: "loot_officer", voidsId: fact.voids_id, reason: fact.reason ?? "", confirmedTransfer: fact.fact_key?.startsWith("transfer-void:") === true };
  }

  return { ...base, kind: fact.kind };
}

const seconds = (iso: string) => Date.parse(iso) / 1000;

function readSnapshotPositions(
  raidId: number,
  cutoff: string,
  now: string,
): Effect.Effect<{ readonly seasonId: number | null; readonly positions: readonly LegendaryPositionRow[] }, D1Failed, LegendaryPositionsStore> {
  return Effect.gen(function* () {
    const seasonId = yield* resolveLegendarySeasonId(raidId);

    if (seasonId !== null) yield* assignLegendaryPositions(cutoff, now, seasonId);
    const positions = seasonId === null ? [] : yield* readLegendaryPositions(seasonId);

    return { seasonId, positions };
  });
}

export function freezeLegendaryChains(
  raidId: number, cutoff: string, now: string, credited: ReadonlyMap<string, number>,
): Effect.Effect<ChainSnapshot | undefined, D1Failed, LegendarySnapshotStores> {
  return Effect.gen(function* () {
    const store = yield* LegendarySnapshotStore;
    const versions = yield* store.readActiveVersions(cutoff);
    const ordered = versions.map(row => ({ ...row, active: row.active === 1, effectiveAt: seconds(row.effective_at) }));

    const active = [...new Set(ordered.map(row => row.chain_id))].flatMap(id => {
      const version = legendaryVersionAtFreeze(ordered.filter(row => row.chain_id === id), seconds(cutoff));

      return version === undefined ? [] : [version];
    });

    if (active.length === 0) return undefined;

    const { seasonId, positions } = yield* readSnapshotPositions(raidId, cutoff, now);

    const { members, facts, unresolved, missing, precursorSeasons } = yield* store.readFreezeInputs({
      raidId,
      cutoff,
      positions: positions.map(row => ({ member_id: row.member_id, position: row.position })),
      precursorIds: active.map(row => row.precursor_id),
      raidSeasonId: seasonId,
    });

    const chains = active.map(row => {
      const { classes, roles, components } = readChainSettings(row);
      const possession = row.slug === "taldramir" ? [row.precursor_id, 266152, 266153] : [row.precursor_id];

      return {
        id: row.chain_id, name: row.name, version: row.version, precursor_id: row.precursor_id, possession_ids: possession,
        classes, roles, components,
        candidates: members.map(member => {
          const memberFacts = facts.flatMap((fact): LegendaryMembershipFact[] => {
            if (fact.member_id !== member.member_id || fact.chain_id !== row.chain_id) return [];
            const parsed = toMembershipFact(fact, seconds(fact.at));

            return parsed === null ? [] : [parsed];
          });

          const status = legendaryStatusAtFreeze(member.member_id, seconds(cutoff), memberFacts);
          const interested = legendaryStatusAtFreeze(member.member_id, seconds(cutoff), memberFacts.filter(fact => fact.kind !== "holder")) === "interested";
          const role = normalizeChainRole(member.role);

          const ineligible = !classes.includes(normalizeChainClass(member.class)) ? `Class: ${member.class}` :
            !roles.includes(role) ? `Approved role: ${role}` : null;

          return {
            member_id: member.member_id, main: member.main, position: member.position,
            tier: (credited.get(member.member_id) ?? 0) >= QUALIFYING_RAIDS ? "qualified" as const : "recruit" as const,
            eligible: ineligible === null, eligibility_reason: ineligible ?? undefined,
            holder: status === "holder", interested,
            unresolved: unresolved.some(pending => pending.chain_id === row.chain_id && pending.member_id === member.member_id),
            last_change: member.kind === null || member.at === null || member.by === null ? undefined : { kind: member.kind, at: member.at, by: member.by },
          };
        }),
      };
    });

    return {
      snapshot: { id: `snapshot-${raidId}`, version: 3 },
      min_writer_version: MIN_CHAIN_WRITER_VERSION,
      chains,
      unreported_raids: missing.map(row => row.id),
      precursor_seasons: precursorSeasons,
    };
  });
}
