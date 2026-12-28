import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { nonNegativeInt, positiveInt } from "@tiger/core/schema";
import { crewOfRaidTitle, forRaidCrew, raidCrew, type CrewSlug } from "@tiger/core/crews";
import { creditedRaidCounts, raidEnrollees } from "./quartermaster.ts";
import { OpeningOrderMismatchError } from "./legendary-positions.ts";
import { chainSnapshotSchema, freezeLegendaryChains } from "./legendary-snapshot.ts";
import { prizedVersion } from "./qm-items.ts";
import type { D1Failed } from "../stores/d1.ts";
import type { LegendaryPositionsStore } from "../stores/legendary-positions-store.ts";
import type { LegendarySnapshotStore } from "../stores/legendary-snapshot-store.ts";
import { QmItemsStore } from "../stores/qm-items-store.ts";
import type { QuartermasterStore } from "../stores/quartermaster-store.ts";
import { RAID_BEFORE_SECONDS } from "../stores/addon-wire.ts";
import { RaidSnapshotStore, type SeasonOpening } from "../stores/raid-snapshot-store.ts";

export type RaidSnapshotStores = RaidSnapshotStore | LegendarySnapshotStore | QmItemsStore | LegendaryPositionsStore | QuartermasterStore;

const SNAPSHOT_WRITE_TRIES = 3;

const characterSchema = Schema.Struct({
  id: Schema.Int,
  member_id: Schema.String,
  first_name: Schema.String,
  last_name: Schema.String,
  is_main: Schema.Int,
  class: Schema.String,
  spec: Schema.String,
  role: Schema.String,
  display_name: Schema.String,
});

const snapshotSchema = Schema.Struct({
  legendary: Schema.optional(chainSnapshotSchema),
  characters: Schema.Array(characterSchema),
  members: Schema.Array(Schema.Struct({ id: Schema.String, display_name: Schema.String })),
  enrollees: Schema.Array(Schema.Struct({ memberId: Schema.String, joinedAt: Schema.String })),
  credited: Schema.Record(Schema.String, Schema.Int),
  prized: Schema.Array(Schema.String),
  prized_ids: Schema.Array(positiveInt).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  prized_version: Schema.String,
  prized_revision: nonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  assignments: Schema.Array(Schema.Struct({
    item_id: Schema.NullOr(positiveInt),
    item_name: Schema.String,
    member_id: Schema.String,
    member: Schema.String,
    crew: Schema.NullOr(Schema.Literals(["onyx", "amber"])).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  open_assignments: Schema.optional(Schema.Array(Schema.String)),
});

const decodeSnapshot = Schema.decodeUnknownOption(snapshotSchema);

export type RaidSnapshot = typeof snapshotSchema.Type & { readonly open_assignments: readonly string[] };

export function raidCrewOf(raidId: number, title: string): Effect.Effect<CrewSlug | null, D1Failed, RaidSnapshotStore> {
  if (crewOfRaidTitle(title) !== null) return Effect.succeed(raidCrew(title, []));

  return Effect.flatMap(RaidSnapshotStore, store => store.raidCrewOf(raidId, title));
}

function liveRecords(raidId: number, startsAt: string, now: string): Effect.Effect<RaidSnapshot, D1Failed, RaidSnapshotStores> {
  return Effect.gen(function* () {
    const store = yield* RaidSnapshotStore;
    const items = yield* QmItemsStore;
    const characters = yield* store.readLiveCharacters();
    const members = yield* store.readLiveMembers();
    const cutoff = new Date(Date.parse(startsAt) - RAID_BEFORE_SECONDS * 1_000).toISOString();
    const { list: prized, revision } = yield* items.prizedListAsOf(cutoff);
    const credited = yield* creditedRaidCounts(startsAt, null, { kind: "internal" });
    const cutoffCredited = yield* creditedRaidCounts(cutoff, null, { kind: "internal" });
    const legendary = yield* freezeLegendaryChains(raidId, cutoff, now, cutoffCredited);

    if (legendary !== undefined) {
      const frozen = yield* store.readFrozenCharacters(cutoff);
      const frozenMembers = [...new Map(frozen.map(row => [row.member_id, { id: row.member_id, display_name: row.display_name }])).values()];
      const enrollees = [...yield* raidEnrollees(startsAt)];
      const version = yield* Effect.promise(() => prizedVersion(prized));

      return {
        characters: frozen, members: frozenMembers, enrollees, credited: Object.fromEntries(credited),
        prized: [...prized.names], prized_ids: [...prized.ids], prized_version: version, prized_revision: revision,
        legendary, assignments: [], open_assignments: [],
      };
    }

    const enrollees = [...yield* raidEnrollees(startsAt)];
    const version = yield* Effect.promise(() => prizedVersion(prized));

    return {
      characters,
      members,
      enrollees,
      credited: Object.fromEntries(credited),
      legendary,
      prized: [...prized.names],
      prized_ids: [...prized.ids],
      prized_version: version,
      prized_revision: revision,
      assignments: [],
      open_assignments: [],
    };
  });
}

function stored(raidId: number): Effect.Effect<RaidSnapshot | null, D1Failed, RaidSnapshotStore> {
  return Effect.gen(function* () {
    const store = yield* RaidSnapshotStore;
    const payload = yield* store.readStoredPayload(raidId);

    if (payload === null) return null;
    const parsed = decodeSnapshot(JSON.parse(payload));

    if (Option.isNone(parsed)) throw new Error(`The loot snapshot of raid ${raidId} cannot be read`);

    const snapshot = parsed.value;

    if (snapshot.open_assignments !== undefined) return { ...snapshot, open_assignments: snapshot.open_assignments };
    const crew = yield* store.crewAtRaid(raidId);
    const scoped = forRaidCrew(snapshot.assignments, crew);

    return { ...snapshot, assignments: [...scoped.used], open_assignments: [...new Set(scoped.open.map(row => row.item_name))] };
  });
}

function sameSeasonOpening(left: SeasonOpening, right: SeasonOpening): boolean {
  return left.seasonId === right.seasonId && left.openingOrder === right.openingOrder;
}

export function raidSnapshot(raid: { readonly id: number; readonly startsAt: string }, now: string): Effect.Effect<RaidSnapshot | null, D1Failed, RaidSnapshotStores> {
  if (Date.parse(now) < Date.parse(raid.startsAt) - RAID_BEFORE_SECONDS * 1_000) return Effect.succeed(null);

  return Effect.gen(function* () {
    const store = yield* RaidSnapshotStore;
    const existing = yield* stored(raid.id);

    if (existing !== null) return existing;

    for (let attempt = 0; attempt < SNAPSHOT_WRITE_TRIES; attempt += 1) {
      const before = yield* store.currentSeasonOpening(raid.id);
      const liveExit = yield* Effect.exit(liveRecords(raid.id, raid.startsAt, now));

      if (Exit.isFailure(liveExit)) {
        const found = Cause.findErrorOption(liveExit.cause);

        if (Option.isNone(found) || !(found.value.cause instanceof OpeningOrderMismatchError)) {
          return yield* Effect.failCause(liveExit.cause);
        }

        const saved = yield* stored(raid.id);

        if (saved !== null) return saved;
        const current = yield* store.currentSeasonOpening(raid.id);

        if (sameSeasonOpening(before, current)) return yield* Effect.failCause(liveExit.cause);

        if (!(yield* store.raidExists(raid.id))) return null;

        continue;
      }

      const snapshot = liveExit.value;
      const payload = JSON.stringify(snapshot);

      if (snapshot.legendary === undefined) {
        yield* store.insertSnapshot(raid.id, now, payload);

        return yield* stored(raid.id);
      }

      const frozen = snapshot.legendary.precursor_seasons;

      if (frozen === undefined) throw new Error(`The Legendary snapshot of raid ${raid.id} has no frozen season`);

      if (frozen.raid_season_id === before.seasonId) {
        yield* store.insertGuardedSnapshot(raid.id, now, payload, frozen.raid_season_id, before.openingOrder);
      }

      const saved = yield* stored(raid.id);

      if (saved !== null) return saved;

      if (!(yield* store.raidExists(raid.id))) return null;
    }

    throw new Error(`The loot season or opening order changed during every freeze of raid ${raid.id}`);
  });
}

export function takeRaidSnapshots(now: string): Effect.Effect<number, D1Failed, RaidSnapshotStores> {
  return Effect.gen(function* () {
    const store = yield* RaidSnapshotStore;
    const due = yield* store.listDueRaids(now);

    if (due.length === 0) return 0;

    for (const raid of due) yield* raidSnapshot({ id: raid.id, startsAt: raid.starts_at }, now);

    return due.length;
  });
}
