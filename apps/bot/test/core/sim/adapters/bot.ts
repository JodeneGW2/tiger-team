import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { LootRecordsStore } from "../../../../src/stores/loot-records-store.ts";
import { PublicStore } from "../../../../src/stores/public-store.ts";
import { awards, type AwardView, settle } from "../../../../src/domain/addon-settlement.ts";
import { RAID_UPLOAD_SECONDS } from "../../../../src/stores/quartermaster-store.ts";
import { mapItemSeason, seasonAccounts, startSeason } from "../../../../src/domain/quartermaster.ts";
import { run } from "../../../run-effect.ts";
import { type RawEvent, readAddonState, storeAddonEvents } from "../../../../src/domain/addon-sync.ts";
import { openMigratedDatabase, SqliteD1 } from "../../../../../../packages/core/test/data-test-adapter.ts";
import { isAssigned, ledgers, type Drop, type Scenario, type Season } from "../oracle.ts";
import { assignmentsOf, asBook, compareMember, emptySlot, epoch, fraction, iso, itemName, mapActions, mappedSeason, players, prizedList, proposed,
  reasons, roster, rosterTimes, seasonId, selection, settlesAtDeadline, slotOf, type PublicLine, type RaidInput, type Result, type Slot } from "../replay.ts";

const decodeLog = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String, claim: Schema.String, reason: Schema.String, excluded: Schema.NullOr(Schema.String) })));

const decodeDetail = Schema.decodeUnknownSync(Schema.Struct({
  group: Schema.NullOr(Schema.String),
  ledger: Schema.NullOr(Schema.String),
  winnerId: Schema.NullOr(Schema.String),
  entries: Schema.Array(Schema.Struct({
    memberId: Schema.String, claim: Schema.String, inGroup: Schema.Boolean, reason: Schema.String,
    before: Schema.optional(Schema.Struct({ num: Schema.String, den: Schema.String, turn: Schema.Finite })),
    after: Schema.optional(Schema.Struct({ num: Schema.String, den: Schema.String, turn: Schema.Finite })),
  })),
}));

const decodeStringOption = Schema.decodeUnknownOption(Schema.String);

const decodeNumber = Schema.decodeUnknownSync(Schema.Finite);

const decodeSettled = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ slot_key: Schema.String, boss: Schema.String, ord: Schema.Finite })));

const decodeAwardRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  slot_key: Schema.String, claims: Schema.NullOr(Schema.String), note: Schema.NullOr(Schema.String), result: Schema.NullOr(Schema.String),
  kind: Schema.String, state: Schema.String, winner_member_id: Schema.NullOr(Schema.String),
})));

const decodeLootSeen = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(Schema.Struct({ slot_key: Schema.String })) }));

type People = ReturnType<typeof players>;

function memberName(people: People, name: string) {
  return people.member.get(name) ?? name;
}

function insertPack(database: DatabaseSync, input: RaidInput, people: People) {
  const { raid } = input;
  const [start, end] = raid.scheduled ?? raid.actual;
  const active = new Map(input.scenario.members.map(({ id, joinedAt }) => [id, joinedAt]));

  for (const officer of raid.officers) if (!active.has(officer)) active.set(officer, start - 600);
  const member = database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?)");
  const character = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");

  for (const [id, joinedAt] of active) member.run(id, id, id === raid.writer ? "gm" : raid.officers.includes(id) ? "officer" : "raider", iso(joinedAt));

  const snapshot = {
    characters: people.characters.map(({ id, member_id, name, class: className, spec, role, main }) => ({
      id, member_id, first_name: name.slice(0, -5), last_name: "Test", class: className, spec, role, is_main: Number(main), display_name: member_id,
    })),
    members: [...active].flatMap(([id, joinedAt]) => joinedAt <= start ? [{ id, display_name: id }] : []),
    enrollees: input.scenario.members.filter(({ joinedAt }) => joinedAt <= start).map(({ id, joinedAt }) => ({ memberId: id, joinedAt: iso(joinedAt) })),
    credited: Object.fromEntries(input.report.qualified.map((id) => [id, 6])),
    prized: [...prizedList(raid).names], prized_ids: [...prizedList(raid).ids], prized_version: "synthetic",
    assignments: assignmentsOf(raid).map(({ itemId, member }) => ({ item_id: itemId, item_name: `Item ${itemId}`, member_id: member, member: people.name(member) })),
  };

  for (const row of snapshot.characters) {
    character.run(row.id, row.member_id, row.first_name, row.last_name, row.class, row.spec,
      row.role === "dps" ? "ranged" : row.role, row.is_main);
  }

  for (const [index, { id }] of input.scenario.members.filter(({ joinedAt }) => joinedAt > start).entries()) {
    character.run(Math.max(0, ...snapshot.characters.map(({ id }) => id)) + index + 1, id, people.name(id).slice(0, -5), "Test", "WARRIOR", "arms", "ranged", 1);
  }

  const mapping = database.prepare("INSERT OR IGNORE INTO qm_items (item_id, name, quality, status, season_id) VALUES (?, ?, ?, 'ordinary', ?)");
  const mapped = input.raid.batches.flatMap(({ drops }) => drops).flatMap((drop) => seasonId(input, drop) === 99 || mappedSeason(input.raid, drop) !== undefined ? [] : [[drop, seasonId(input, drop)] as const]);

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (?, ?, ?, ?, 40, ?, ?)")
    .run(input.raidId, iso(start), iso(end), raid.id, raid.completed ? "done" : "planned", Number(raid.scheduled === null));
  database.prepare("INSERT INTO raid_loot_snapshots (raid_id, taken_at, payload) VALUES (?, ?, ?)")
    .run(input.raidId, iso(start), JSON.stringify(snapshot));
  database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_at, started_by, ledger_revision) VALUES (1, ?, 'open', 'synthetic', ?, ?, ?)")
    .run(input.season, iso(start - 600), raid.writer, input.ledgerRevision);

  const account = database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (1, ?, ?, ?, ?, ?)");

  for (const ledger of ledgers) {
    for (const { member: id, credit: [num, den], turn } of input.opening[ledger]) account.run(ledger, id, String(num), String(den), turn);
  }

  database.prepare("UPDATE qm_seasons SET ledger_revision = ? WHERE id = 1").run(input.ledgerRevision);

  for (const [index, closed] of input.closedSeasons.entries()) {
    database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_at, started_by, ledger_revision) VALUES (?, ?, 'closed', 'synthetic', ?, ?, 0)")
      .run(index + 2, closed.id, iso(start - 700), raid.writer);

    for (const ledger of ledgers) {
      for (const { member: id, credit: [num, den], turn } of closed.ledgers[ledger]) {
        database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (?, ?, ?, ?, ?, ?)").run(index + 2, ledger, id, String(num), String(den), turn);
      }
    }
  }

  for (const [drop, season] of mapped) mapping.run(drop.itemId, itemName(drop), drop.quality ?? 4, season);
}

type Event = { readonly by: string; readonly event: RawEvent & { readonly at: number } };

function handoffsOf(input: RaidInput) {
  return input.raid.batches.flatMap(({ actions }) => actions).concat(input.raid.actions ?? []).filter((action) => action.kind === "handoff")
    .sort((left, right) => left.at - right.at);
}

function realOutbox(input: RaidInput, people: People, events: readonly RawEvent[]): Event[] {
  let by = input.raid.writer;

  return events.map((event) => {
    const to = decodeStringOption(event["to"]);

    if (event["kind"] === "handoff" && Option.isSome(to)) by = people.member.get(to.value) ?? by;

    return { by, event: { ...event, at: decodeNumber(event["at"]) } };
  });
}

function reportsAfterSettlement(input: RaidInput): boolean {
  return input.scenario.id === "contradictory delivery after D1 settlement";
}

function outbox(input: RaidInput, people: People): Event[] {
  const { raid } = input;
  const events: Event[] = [];
  const handoffs = handoffsOf(input);

  const writerAt = (at: number) => handoffs.filter((action) => action.at <= at).at(-1)?.to ?? raid.writer;
  const push = (at: number, payload: RawEvent, by = writerAt(at)) => events.push({ by, event: { ...payload, at: epoch + at } });

  for (const at of rosterTimes(raid)) push(at, { kind: "roster", members: roster(input, people, at) });

  for (const action of handoffs) push(action.at, { kind: "handoff", to: people.name(action.to), from: people.name(action.from) }, action.to);
  let position = 0;
  const seen = new Set<string>();

  for (const batch of raid.batches) {
    const drops = batch.drops.filter((drop) => !seen.has(drop.slotKey) && !isAssigned(drop));

    push(batch.openedAt, { kind: "loot_seen", boss: batch.id, items: batch.drops.map((drop) => ({
      slot_key: drop.slotKey, name: itemName(drop), item_id: drop.itemId, quality: drop.quality ?? 4,
    })) });

    const boss = input.report.batches.find(({ id }) => id === batch.id);

    for (const drop of batch.drops.filter((candidate) => isAssigned(candidate) && !seen.has(candidate.slotKey))) {
      const entry = boss?.assigned.find(({ slotKey }) => slotKey === drop.slotKey);

      seen.add(drop.slotKey);
      push(batch.openedAt, { kind: "roster", members: roster(input, people, batch.openedAt) });
      push(batch.openedAt + 1, { kind: "award", slot_key: drop.slotKey, item_id: drop.itemId, name: itemName(drop), boss: batch.id, assigned: true,
        assigned_member_id: drop.assigned ?? "", assigned_in_raid: !(entry?.held ?? false), winner: people.name(drop.assigned ?? ""), ledger: null, selected_group: null,
        contested: false, ledger_revision: input.ledgerRevision, season_id: seasonId(input, drop), claimants: [], passes: [],
      });

      for (const { action, result } of boss?.attempts ?? []) {
        if (action.kind !== "given" || action.slotKey !== drop.slotKey || (result !== "accepted" && result !== "wrong-recipient")) continue;
        push(action.at, { kind: "given", slot_key: drop.slotKey, item_id: drop.itemId, name: itemName(drop), to: people.name(action.to), how: "trade" }, action.by);
      }
    }

    for (const slot of boss?.order ?? batch.savedOrder?.filter((key) => drops.some(({ slotKey }) => slotKey === key)) ?? drops.map(({ slotKey }) => slotKey)) {
      const drop = drops.find(({ slotKey }) => slotKey === slot);

      if (!drop) continue;
      seen.add(slot);
      position += 1;
      const copy = boss?.copies.find((candidate) => slotOf(candidate) === slot);

      const attempt = boss?.attempts.find(({ action, result }) => "slotKey" in action && action.slotKey === slot &&
        (action.kind === "given" || action.kind === "give-selected") && result === "accepted");

      const resolved = boss ? proposed(boss, slot) : undefined;
      const picked = resolved ? selection(resolved) : undefined;
      const attempts = boss?.attempts.filter(({ action }) => "slotKey" in action && action.slotKey === slot) ?? [];
      const originalClaims = boss?.claims.find(({ slotKey }) => slotKey === slot);
      const correction = attempts.findLast(({ action, result }) => action.kind === "correction" && result === "accepted");
      const departure = attempts.find(({ action, result }) => (action.kind === "given" || action.kind === "give-selected") && result === "accepted");
      const replayAt = correction?.action.at ?? (originalClaims?.excluded.some(({ reason }) => reason === "recipient-left") ? departure?.action.at : undefined);
      const at = Math.max(batch.closedAt, replayAt ?? batch.closedAt);
      const name = itemName(drop);

      const claimants: Array<{ name: string; included: boolean; credit_before: string; turn_before: number; credit_after: string; turn_after: number; reason?: string }> = picked?.changes.map(({ before, after }) => ({
        name: people.name(before.member), included: true,
        credit_before: before.credit, turn_before: attempts.flatMap(({ action, result }) => result === "turn-mismatch" && action.kind === "given" && before.member === picked.winner && action.checkpointTurn !== undefined ? [action.checkpointTurn] : [])[0] ?? before.turn, credit_after: after.credit,
        turn_after: after.turn,
      })) ?? [];

      for (const { claim, reason } of originalClaims?.excluded ?? []) {
        if (reason === "not-entitled") claimants.push({ name: people.name(claim.member), included: false,
          reason: "Not eligible for loot.", credit_before: "0/1", credit_after: "0/1", turn_before: 1, turn_after: 1,
        });

        if (reason === "offline-at-raid-end") claimants.push({ name: people.name(claim.member), included: false,
          reason: "Did not reconnect before raid end.", credit_before: "0/1", credit_after: "0/1", turn_before: 1, turn_after: 1,
        });
      }

      const entries = (originalClaims?.locked ?? []).filter(({ reason, source }) => reason !== "unusable" && source !== "correction").map((entry) => ({
        name: people.name(entry.member), claim: entry.choice, source: entry.source, at: epoch + entry.at, reason: entry.reason ?? "",
      }));

      push(at, { kind: "roster", members: roster(input, people, at) });

      const locked = { kind: "claims", slot_key: slot, batch_id: batch.id, item_id: drop.itemId, name,
        opened_at: epoch + batch.openedAt, closed_at: epoch + batch.closedAt, closed_by: batch.closedBy ?? "timer",
        multi_slot: drop.multiSlot, entries,
      };

      push(correction ? batch.closedAt : at, locked);

      if (correction) {
        const correctedEntries = (originalClaims?.entries ?? []).filter(({ reason }) => reason !== "unusable").map((entry) => ({
          name: people.name(entry.member), claim: entry.choice, source: entry.source === "correction" ? "lm_self" : entry.source,
          at: epoch + entry.at, reason: entry.reason ?? "",
        }));

        push(at, { ...locked, entries: correctedEntries });
      }

      if (copy?.status !== "blocked" && copy?.status !== "unresolved") {
        push(at, { kind: "award", slot_key: slot, item_id: drop.itemId, name, boss: batch.id, order: position,
          winner: picked ? people.name(picked.winner) : null, ledger: picked?.ledger ?? null, selected_group: picked?.group ?? null,
          contested: (picked?.changes.length ?? 0) > 1, ledger_revision: input.ledgerRevision,
          season_id: seasonId(input, drop), claimants,
          passes: (originalClaims?.entries ?? []).filter(({ source }) => source === "correction").map(({ member }) => people.name(member)),
        });
      }

      for (const { action } of attempts) {
        if (action.kind !== "given" && action !== attempt?.action) continue;

        if (action.kind !== "given" && action.kind !== "give-selected") continue;
        const receiver = action.kind === "given" ? action.to : picked?.winner;

        if (!receiver) continue;
        const to = people.name(receiver);
        const online = roster(input, people, action.at).some((row) => row.name === to && row.online);

        if (online) push(action.at, { kind: "given", slot_key: slot, item_id: drop.itemId, name, to, how: "trade" }, action.by);
      }
    }
  }

  return events.sort((left, right) => left.event.at - right.event.at);
}

function readOrder(database: DatabaseSync, views: readonly AwardView[]) {
  const order: Record<string, string[]> = {};

  const settled = decodeSettled(database.prepare("SELECT slot_key, boss, ord FROM addon_awards WHERE kind = 'claim'").all());

  const waiting = views.flatMap(({ assigned, slot_key: slot, boss, order: ord }) => assigned === true || settled.some((row) => row.slot_key === slot) ? [] : [{ slot_key: slot, boss, ord }]);

  for (const { slot_key: slot, boss } of [...settled, ...waiting].sort((left, right) => left.ord - right.ord || (left.slot_key < right.slot_key ? -1 : 1))) {
    (order[boss] ??= []).push(slot);
  }

  return order;
}

async function upload(database: DatabaseSync, d1: SqliteD1, input: RaidInput, people: People, stage: "first" | "later", real?: readonly RawEvent[]) {
  const officers = input.raid.officers;
  const packets = real ? realOutbox(input, people, real) : outbox(input, people);
  const simultaneous = !reportsAfterSettlement(input);
  const laterAt = (input.raid.scheduled ?? input.raid.actual)[1] + (simultaneous ? 3_601 : RAID_UPLOAD_SECONDS + 60);
  const uploadedAt = iso(stage === "first" ? input.raid.actual[1] + 1 : laterAt);
  const addDevice = database.prepare("INSERT OR IGNORE INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES (?, ?, ?, 'Synthetic', ?)");

  for (const [index, memberId] of officers.entries()) {
    const id = `synthetic-device-${index}`;
    const installId = `synthetic-install-${index}`;
    addDevice.run(id, memberId, `synthetic-hash-${index}`, uploadedAt);

    const events = packets.flatMap(({ by, event }, sequence) => {
      const later = !simultaneous && event["kind"] === "given" && event.at === epoch + 150;

      return by === memberId && (stage === "later") === later ? [{ ...event, seq: real ? decodeNumber(event["seq"]) : sequence + 1 }] : [];
    });

    if (!events.length) continue;
    const stored = await run(d1, storeAddonEvents({ id, memberId, displayName: memberId }, installId, events, uploadedAt));
    assert.equal(stored.stored, events.length, `Upload count for ${input.scenario.id}.`);
    assert.equal(stored.rejected, 0, `Rejected envelope for ${input.scenario.id}.`);
  }

  const invalid = database.prepare("SELECT kind, payload FROM addon_events WHERE valid = 0").all();
  assert.deepEqual(invalid, [], `Invalid event for ${input.scenario.id}.`);
}

async function incidents(database: DatabaseSync, d1: SqliteD1, input: RaidInput, drops: ReadonlyMap<string, Drop>) {

  for (const boss of input.report.batches) {
    for (const incident of boss.incidents) {
      if (!("kind" in incident) || incident.kind !== "correction-after-delivery") continue;
      const drop = drops.get(incident.slotKey);

      if (!drop) continue;

      const record = { kind: "correction", raidId: input.raidId, itemName: itemName(drop), slotKey: incident.slotKey, fromMemberId: incident.from,
        toMemberId: incident.to, summary: incident.reason, key: `${incident.slotKey}-${incident.at}`, now: iso(incident.at) } as const;

      const first = await run(d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: incident.by }, record)));
      const retry = await run(d1, Effect.flatMap(LootRecordsStore, store => store.record({ member_id: incident.by }, record)));
      assert.ok(first.outcome === "recorded");
      assert.ok(retry.outcome === "already_recorded");
      assert.deepEqual(first.incident, retry.incident);

      const resolved = await run(d1, Effect.flatMap(LootRecordsStore, store => store.resolve({ member_id: incident.by }, { id: first.incident.id, resolution: "Reviewed.", now: iso(incident.at + 1) })));
      const repeated = await run(d1, Effect.flatMap(LootRecordsStore, store => store.resolve({ member_id: incident.by }, { id: first.incident.id, resolution: "Another value.", now: iso(incident.at + 2) })));
      assert.ok(resolved.outcome === "resolved" && repeated.outcome === "already_resolved");
      assert.deepEqual(resolved.incident, repeated.incident);
      const downloaded = await run(d1, readAddonState(null, iso(incident.at + 3)));
      const synced = downloaded.records.corrections.find(({ id }) => id === first.incident.id);
      assert.ok(synced);
      assert.equal(synced.resolution, "Reviewed.");
      assert.equal(synced.slot_key, first.incident.slotKey);
      assert.throws(() => database.prepare("DELETE FROM loot_incidents WHERE id = ?").run(first.incident.id), /append-only/u);
    }
  }

  return database.prepare("SELECT kind, slot_key, from_member_id, to_member_id, recorded_by FROM loot_incidents ORDER BY id").all();
}

export async function runBot(input: RaidInput, real?: readonly RawEvent[]): Promise<Result> {
  const { database } = openMigratedDatabase();

  try {
    const d1 = new SqliteD1(database);
    const people = players(input);
    insertPack(database, input, people);
    const closedRevisions = input.closedSeasons.map((_, index) => database.prepare("SELECT ledger_revision AS revision FROM qm_seasons WHERE id = ?").get(index + 2)?.["revision"]);
    const [start, end] = input.raid.scheduled ?? input.raid.actual;

    for (const { member, bench } of input.raid.raiders) {
      for (const [from, to] of bench) await run(d1, Effect.flatMap(LootRecordsStore, store => store.markBench({ member_id: input.raid.writer }, {
        raidId: input.raidId, memberId: member, fromMinute: Math.floor((from - start) / 60),
        toMinute: Math.floor((to - start) / 60), now: iso(from),
      })));
    }

    await upload(database, d1, input, people, "first", real);
    const until = iso(Math.max(end + 3_600, input.raid.actual[1] + 1_201));
    const deadline = iso(end + RAID_UPLOAD_SECONDS);
    const finish = settlesAtDeadline(input) || reportsAfterSettlement(input) || Object.values(input.expected.slots).some(({ status }) => status === "undelivered") ? deadline : until;
    let result = await run(d1, settle(input.raidId, finish, { officers: null, raid: null }));

    while (result.outcome === "more") result = await run(d1, settle(input.raidId, finish, { officers: null, raid: null }));

    const mappings = mapActions(input.raid);

    if (mappings.length > 0) {

      for (const { itemId, season } of mappings) {
        const held = database.prepare("SELECT COUNT(*) AS n FROM addon_awards WHERE item_id = ?").get(itemId);

        assert.equal(held?.["n"], 0, `The award of item ${itemId} waits for its season in ${input.scenario.id}.`);
        const mapped = await run(d1, mapItemSeason({ member_id: input.raid.writer }, { refs: [{ itemId }], season, now: finish }));

        assert.equal(mapped.outcome, "ok");
        assert.deepEqual(mapped.outcome === "ok" ? mapped.value.raidIds : [], [input.raidId], "The mapping names the raid that holds the award.");
      }

      result = await run(d1, settle(input.raidId, finish, { officers: null, raid: null }));

      while (result.outcome === "more") result = await run(d1, settle(input.raidId, finish, { officers: null, raid: null }));
    }

    if (reportsAfterSettlement(input)) {
      assert.equal(result.outcome, "settled", "the raid is settled for good before the later report");
      await upload(database, d1, input, people, "later", real);
      const next = await run(d1, settle(input.raidId, iso(end + RAID_UPLOAD_SECONDS + 120), { officers: null, raid: null }));

      assert.equal(next.outcome, "busy");
    }

    const drops = new Map(input.raid.batches.flatMap(({ drops: items }) => items.map((drop) => [drop.slotKey, drop] as const)));
    const issues = await incidents(database, d1, input, drops);
    const views = await run(d1, awards(input.raidId, finish));
    const slots: Record<string, Slot> = {};

    const awardRows = decodeAwardRows(database.prepare(`SELECT a.slot_key, a.claims, a.note, d.result, a.kind, a.state, a.winner_member_id FROM addon_awards a
      LEFT JOIN qm_drops d ON d.slot_key = a.slot_key ORDER BY a.ord, a.slot_key`).all());

    for (const row of awardRows) {
      const slot = row.slot_key;
      const view = views.find(({ slot_key }) => slot_key === slot);
      const result = row.result === null ? undefined : decodeDetail(JSON.parse(row.result));
      const exclusions = new Set<string>();
      const claimFacts: string[] = [];
      const detail = row.note ?? undefined;

      if (row.claims !== null) {
        for (const item of decodeLog(JSON.parse(row.claims))) {
          if (item.claim === "pass" && ["already-owned", "breaks-set-bonus"].includes(item.reason) && item.excluded === null) {
            claimFacts.push(`${memberName(people, item.name)}:${item.reason}`);
          }

          if (item.claim === "pass" || item.excluded === null || item.excluded === "The loot master marked a pass." ||
            item.excluded === "Not checked: the award was refused.") continue;
          exclusions.add(`${memberName(people, item.name)}:${reasons.get(item.excluded) ?? item.excluded}`);
        }
      }

      for (const item of result?.entries ?? []) {
        if (!item.inGroup && item.claim !== "pass") exclusions.add(`${item.memberId}:${reasons.get(item.reason) ?? item.reason}`);
      }

      const selected = result?.group && result.ledger && result.winnerId ? {
        group: result.group, ledger: result.ledger, winner: result.winnerId,
        changes: result.entries.flatMap(({ memberId: member, before, after }) => before && after ? [{
          before: { member, credit: `${before.num}/${before.den}`, turn: before.turn },
          after: { member, credit: `${after.num}/${after.den}`, turn: after.turn },
        }] : []).sort((left, right) => compareMember(left.before, right.before)),
      } : undefined;

      const incidentList = issues.filter((entry) => entry["slot_key"] === slot).map((entry) => {
        if (!input.raid.scheduled && detail?.includes("optional run")) return "optional-conflict";

        if (entry["kind"] === "correction") return `correction:${String(entry["from_member_id"])}:${String(entry["to_member_id"])}:${String(entry["recorded_by"])}`;

        if (entry["kind"] === "wrong_delivery") return `wrong-recipient:${String(entry["from_member_id"])}:${String(entry["to_member_id"])}`;

        if (detail?.includes("joined after the Data.lua download")) return "late-claim";

        if (detail !== undefined && /only the open season is live|a new loot season started/iu.test(detail)) return "closed-season";

        if (detail?.includes("before and") && detail?.includes("after, and the addon sent")) {
          return input.scenario.id === "turn mismatch" ? "turn-mismatch" : "ledger-mismatch";
        }

        return String(entry["kind"]);
      }).sort();

      const status = !input.raid.scheduled && view?.state === "conflict" && detail?.includes("optional run") ? "optional" : row.state === "held" ? "held" : view?.state ?? "missing";
      const assignee = row.kind === "assigned" && row.state !== "conflict" && row.state !== "undelivered" ? row.winner_member_id ?? undefined : undefined;

      slots[slot] = { status, assignee, exclusions: [...exclusions].sort(), incidents: incidentList,
        selection: selected, detail, claimFacts: claimFacts.sort(),
      };
    }

    for (const view of views) slots[view.slot_key] ??= emptySlot(view.state);

    const publicRows = (await run(d1, Effect.flatMap(PublicStore, store => store.publicLoot({ member_id: "public" })))).loot;
    const publicLog: PublicLine[] = publicRows.flatMap((row) => row.kind === null ? [] : [{ slot: "", line: `${row.item_name}|${memberName(people, `${row.character_first_name} ${row.character_last_name}`)}|${row.kind}` }]);

    const seen = database.prepare("SELECT payload FROM addon_events WHERE kind = 'loot_seen' AND valid = 1").all().flatMap((row) =>
      decodeLootSeen(JSON.parse(String(row["payload"]))).items.map(({ slot_key }) => slot_key));

    for (const slot of seen) slots[slot] ??= emptySlot(input.raid.scheduled ? "blocked" : "optional");
    const accounts = await run(d1, seasonAccounts(1));
    const closed: Record<string, Result["book"]> = {};

    for (const [index, { id }] of input.closedSeasons.entries()) {
      const rows = await run(d1, seasonAccounts(index + 2));

      assert.equal(database.prepare("SELECT ledger_revision AS revision FROM qm_seasons WHERE id = ?").get(index + 2)?.["revision"], closedRevisions[index], `The closed season ${id} keeps its revision in ${input.scenario.id}.`);

      closed[id] = asBook((ledger) => [...rows.get(ledger) ?? []].map(([member, { credit, turn }]) => ({
        member, credit: fraction([credit.num, credit.den]), turn,
      })).sort(compareMember));
    }

    return {
      slots, order: readOrder(database, views), closed, publicLog,
      book: asBook((ledger) => [...accounts.get(ledger) ?? []].map(([member, { credit, turn }]) => ({
        member, credit: fraction([credit.num, credit.den]), turn,
      })).sort(compareMember)),
      attendance: Object.fromEntries(database.prepare("SELECT member_id, minutes FROM attendance").all().map((row) =>
        [String(row["member_id"]), Number(row["minutes"]) * 60])),
    };
  } finally {
    database.close();
  }
}

export async function runDraw(draw: NonNullable<Scenario["firstDraw"]>) {
  const { database } = openMigratedDatabase();

  try {
    const d1 = new SqliteD1(database);
    const gm = draw.roster[0];

    assert.ok(gm);
    const insert = database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, ?, ?)");

    for (const id of draw.roster) insert.run(id, id, id === gm ? "gm" : "raider", iso(0));
    const started = await run(d1, startSeason({ member_id: gm }, { name: draw.season, seed: draw.seed, now: iso(60) }));

    assert.ok(started.outcome === "ok");
    assert.equal(started.value.season.seed, draw.seed);
    const retry = await run(d1, startSeason({ member_id: gm }, { name: draw.season, seed: "another seed", now: iso(61) }));
    assert.equal(retry.outcome, "already_open");
    const accounts = await run(d1, seasonAccounts(started.value.season.id));

    return ledgers.map((ledger) => [...accounts.get(ledger) ?? []].sort((a, b) => a[1].turn - b[1].turn).map(([member]) => member));
  } finally {
    database.close();
  }
}

export async function runSeasonChange(input: { readonly members: Scenario["members"]; readonly source: Season; readonly name: string; readonly at: number }): Promise<Result["book"]> {
  const { database } = openMigratedDatabase();

  try {
    const d1 = new SqliteD1(database);
    const actor = "season-officer";

    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'officer', '[\"loot\"]', ?)").run(actor, actor, iso(input.at + 10_000_000));
    const member = database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, ?, 'raider', ?)");

    for (const { id, joinedAt } of input.members) member.run(id, id, iso(joinedAt));
    database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_at, started_by) VALUES (1, ?, 'open', 'synthetic', ?, ?)").run(input.source.id, iso(input.at - 1_000), actor);
    const account = database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (1, ?, ?, ?, ?, ?)");

    for (const ledger of ledgers) {
      for (const { member: id, credit: [num, den], turn } of input.source.ledgers[ledger]) account.run(ledger, id, String(num), String(den), turn);
    }

    const opened = await run(d1, startSeason({ member_id: actor }, { name: input.name, seed: "unused", now: iso(input.at) }));

    assert.equal(opened.outcome, "ok", `The season change of ${input.name}.`);
    assert.equal((await run(d1, startSeason({ member_id: actor }, { name: input.name, seed: "unused", now: iso(input.at + 1) }))).outcome, "already_open", "A repeat of the same change saves nothing.");
    const accounts = await run(d1, seasonAccounts(2));

    return asBook((ledger) => [...accounts.get(ledger) ?? []].map(([id, { credit, turn }]) => ({ member: id, credit: fraction([credit.num, credit.den]), turn }))
      .sort((left, right) => left.turn - right.turn));
  } finally {
    database.close();
  }
}
