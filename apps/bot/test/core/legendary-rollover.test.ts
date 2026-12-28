import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import * as Effect from "effect/Effect";
import { type AddonState, type RawEvent } from "../../src/domain/addon-sync.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { readLegendaryState, runLegendaryMemberAction, runLegendaryOfficerAction } from "../../src/domain/legendary-actions.ts";
import { legendaryCopyDecisions, legendaryRaidSnapshot, replayLegendaryRaid } from "../../src/domain/legendary-reconciliation.ts";
import { raidSnapshot } from "../../src/domain/raid-snapshot.ts";
import { LootRecordsStore, type BenchInput, type IncidentInput } from "../../src/stores/loot-records-store.ts";
import {
  characterList,
  characterMain,
  characterSpecSet,
} from "../../src/domain/member-commands.ts";
import type {
  CharacterSpecInput,
  CharacterSpecLeasedInput,
  CharacterSpecLeasedResult,
  CharacterSpecResult,
  CharacterSpecRunLease,
} from "../../src/stores/member-command-store.ts";
import { characterVersion } from "../../src/stores/member-policy.ts";
import type { Actor } from "../../src/stores/jobs-store.ts";
import { mapItemSeason, pendingSeasonAwards, startSeason } from "../../src/domain/quartermaster.ts";
import { run } from "../run-effect.ts";
import { readLegendaryUpload, ALT_OF_M1, award, claims, given, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICER_NAMES, OFFICERS, openFixture, RAID_CHANNEL, roster } from "./addon-fixture.ts";
import { SqliteD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { expectedOffer } from "../../../../packages/core/test/legendary-oracle.ts";
import { addCredit, credit, type Credit } from "./sim/oracle.ts";

const BASE_AT = "2026-09-01T00:00:00.000Z";

const PUBLISH_AT = "2026-09-02T00:00:00.000Z";

const EFFECTIVE_AT = "2026-09-05T00:00:00.000Z";

const RELEASE = "0.14.16";

const BOUGH = 266_151;

const BOUGH_NAME = "Twisted Bough of the World Tree";

const SECOND_CHAIN_ITEM = 266_999;

const SECOND_CHAIN_SLUG = "synthetic-blade";

const SECOND_CHAIN_NAME = "Synthetic Blade";

const RAID_RANKS = new Set(["gm", "officer", "raider", "founding", "trial", "reserve"]);

const DAY_MS = 86_400_000;

const HOUR_MS = 3_600_000;

const MINUTE_MS = 60_000;

const DAY_ZERO_MS = Date.parse("2026-09-18T17:00:00.000Z");

const decodeOpening = Schema.decodeUnknownSync(Schema.Struct({
  ordinary: Schema.Array(Schema.String),
  prized: Schema.Array(Schema.String),
  offspec: Schema.Array(Schema.String),
}));

const decodeAccountRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  member_id: Schema.String,
  credit_num: Schema.String,
  credit_den: Schema.String,
  turn: positiveInt,
})));

const decodeMemberRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  id: Schema.String,
  rank: Schema.String,
  left_at: Schema.NullOr(Schema.String),
  joined_at: Schema.String,
})));

const decodeMainRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  member_id: Schema.String,
  name: Schema.String,
})));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodePositiveInt = Schema.decodeUnknownSync(positiveInt);

interface ClosingEntry {
  readonly memberId: string;
  readonly balance: Credit;
  readonly turn: number;
}

interface EnrolleeEntry {
  readonly memberId: string;
  readonly joinedAt: string;
}

interface RaidTimes {
  readonly id: number;
  readonly startMs: number;
  readonly startIso: string;
  readonly endIso: string;
  readonly freezeIso: string;
  readonly uploadIso: string;
  readonly deadlineIso: string;
  readonly afterDeadlineIso: string;
  readonly startUnix: number;
  readonly endUnix: number;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFraction(left: Credit, right: Credit): number {
  const diff = left[0] * right[1] - right[0] * left[1];

  return diff === 0n ? 0 : diff < 0n ? -1 : 1;
}

function expectedOpening(closing: readonly ClosingEntry[], enrollees: readonly EnrolleeEntry[]): readonly string[] {
  const carried = closing
    .toSorted((left, right) => compareFraction(right.balance, left.balance) || left.turn - right.turn || compareText(left.memberId, right.memberId))
    .map(entry => entry.memberId);

  const known = new Set(carried);

  const appended = enrollees
    .filter(entry => !known.has(entry.memberId))
    .toSorted((left, right) => Date.parse(left.joinedAt) - Date.parse(right.joinedAt) || compareText(left.memberId, right.memberId))
    .map(entry => entry.memberId);

  return [...carried, ...appended];
}

function expectedPositions(opening: readonly string[], late: readonly string[] = []): ReadonlyMap<string, number> {
  const positions = new Map<string, number>();

  for (const memberId of opening) positions.set(memberId, positions.size + 1);

  for (const memberId of late) {
    if (!positions.has(memberId)) positions.set(memberId, positions.size + 1);
  }

  return positions;
}

function createRng(seed: number): (limit: number) => number {
  let state = seed >>> 0;

  return (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;

    return (state >>> 16) % limit;
  };
}

function raidWindow(id: number, dayOffset: number, hourOffset = 0): RaidTimes {
  const startMs = DAY_ZERO_MS + dayOffset * DAY_MS + hourOffset * HOUR_MS;
  const endMs = startMs + 2 * HOUR_MS;

  return {
    id,
    startMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    freezeIso: new Date(startMs - 30 * MINUTE_MS).toISOString(),
    uploadIso: new Date(endMs + 10 * MINUTE_MS).toISOString(),
    deadlineIso: new Date(endMs + 6 * HOUR_MS).toISOString(),
    afterDeadlineIso: new Date(endMs + 6 * HOUR_MS + MINUTE_MS).toISOString(),
    startUnix: Math.floor(startMs / 1_000),
    endUnix: Math.floor(endMs / 1_000),
  };
}

function raidEvent(raid: RaidTimes, season: number) {
  return (seq: number, offset: number, fields: RawEvent): RawEvent => ({
    ...fields, seq, rseq: seq, at: raid.startUnix + offset, raid_id: raid.id, package_id: `p${raid.id}-${season}`, snapshot_id: `snapshot-${raid.id}`,
  });
}

function buildChainWalkEvents(input: {
  readonly raid: RaidTimes;
  readonly seasonId: number;
  readonly installId: string;
  readonly chainId?: number;
  readonly itemId?: number;
  readonly itemName?: string;
  readonly rosterNames: readonly string[];
  readonly passes?: readonly { readonly memberId: string; readonly main: string }[];
  readonly winner: { readonly memberId: string; readonly main: string };
  readonly delivered: boolean;
  readonly deliveredTo?: string;
  readonly includeRaidEnd?: boolean;
}) {
  const chainId = input.chainId ?? 1;
  const itemId = input.itemId ?? BOUGH;
  const itemName = input.itemName ?? BOUGH_NAME;
  const source = `Creature-r${input.raid.id}-c${chainId}`;
  const slot = `${source}:1`;
  const key = `${input.raid.id}:${source}:${itemId}:1` as const;
  const identity = { chain_id: chainId, attempt: 1, slot_key: slot, copy_key: key };
  const item = { name: itemName, item_id: itemId, boss: "Nythus" };
  const packageId = `p${input.raid.id}-${input.seasonId}`;
  const snapshotId = `snapshot-${input.raid.id}`;
  const events: RawEvent[] = [];
  let seq = 1;
  let rseq = 1;

  const push = (kind: string, offset: number, fields: RawEvent) => {
    events.push({ ...fields, kind, seq, rseq, at: input.raid.startUnix + offset, raid_id: input.raid.id, package_id: packageId, snapshot_id: snapshotId });
    const ref = `${input.installId}:${seq}`;
    seq += 1;
    rseq += 1;

    return ref;
  };

  const rosterRef = push("roster", 100, { members: input.rosterNames.map(name => ({ name, online: true })) });
  const seenRef = push("loot_seen", 120, { boss: item.boss, items: [{ ...item, quality: 4, slot_key: slot, source_guid: source, copy_key: key, candidates: [...input.rosterNames] }] });
  push("chain_start", 150, { ...identity, roster_ref: rosterRef, loot_seen_ref: seenRef, possession: [] });

  let offset = 151;
  let offerNo = 1;
  const codes = ["AB23", "CD45", "EF67", "GH89", "JK23", "MN45"];

  for (const passed of input.passes ?? []) {
    const code = codes[offerNo - 1] ?? `P${offerNo}23`;
    push("chain_offer", offset, { ...identity, member_id: passed.memberId, main: passed.main, code, offer_no: offerNo, window_sec: 60, deadline: input.raid.startUnix + offset + 60 });
    push("chain_reply", offset + 1, { ...identity, member_id: passed.memberId, sender: passed.main, code, offer_no: offerNo, source: "addon", answer: "pass", received_at: input.raid.startUnix + offset + 1 });
    offset += 2;
    offerNo += 1;
  }

  const winCode = codes[offerNo - 1] ?? `W${offerNo}23`;
  push("chain_offer", offset, { ...identity, member_id: input.winner.memberId, main: input.winner.main, code: winCode, offer_no: offerNo, window_sec: 60, deadline: input.raid.startUnix + offset + 60 });
  push("chain_reply", offset + 1, { ...identity, member_id: input.winner.memberId, sender: input.winner.main, code: winCode, offer_no: offerNo, source: "addon", answer: "keep", received_at: input.raid.startUnix + offset + 1 });
  push("award", offset + 2, { ...item, ...identity, chain: true, winner_member_id: input.winner.memberId, winner: input.winner.main, walk: [] });

  if (input.delivered) {
    push("given", offset + 3, { ...item, ...identity, how: "master_loot", to: input.deliveredTo ?? input.winner.main });
  }

  if (input.includeRaidEnd !== false) {
    push("raid_end", input.raid.endUnix - input.raid.startUnix, { final_rseq: rseq, handoffs: [], copies: [key] });
  }

  return { events, key, slot, nextSeq: seq };
}

async function openRolloverGuild(options: {
  readonly db?: (d1: D1Database) => D1Database;
  readonly optIns?: readonly string[];
} = {}) {
  const fixture = await openFixture(options.db === undefined ? {} : { db: options.db });
  const db = fixture.database;
  db.exec(`UPDATE qm_chain_member_history SET at = '${BASE_AT}';
    UPDATE qm_chain_character_history SET at = '${BASE_AT}';
    UPDATE raids SET title = 'Onyx', starts_at = '${raidWindow(1, 0).startIso}', ends_at = '${raidWindow(1, 0).endIso}', season_id = 1 WHERE id = 1;`);

  db.exec(`INSERT INTO qm_accounts (season_id, ledger, member_id, turn)
      SELECT season_id, ledger, 'm5', MAX(turn) + 1 FROM qm_accounts GROUP BY season_id, ledger;`);

  db.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
    VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Synthetic rollover test', ?, ?)`).run(PUBLISH_AT, EFFECTIVE_AT);
  db.prepare("INSERT INTO qm_chain_activation VALUES (1, 'gm', ?, 'Synthetic checks')").run(PUBLISH_AT);

  for (const memberId of options.optIns ?? ["m1", "m2", "m3", "m4"]) {
    db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, ?)").run(memberId, memberId, PUBLISH_AT);
  }

  const qm = {
    startSeason: (...args: Parameters<typeof startSeason>) => run(fixture.d1, startSeason(...args)),
    mapItemSeason: (...args: Parameters<typeof mapItemSeason>) => run(fixture.d1, mapItemSeason(...args)),
    pendingSeasonAwards: (...args: Parameters<typeof pendingSeasonAwards>) => run(fixture.d1, pendingSeasonAwards(...args)),
  };

  const actions = {
    read: (...args: Parameters<typeof readLegendaryState>) => run(fixture.d1, readLegendaryState(...args)),
    member: (...args: Parameters<typeof runLegendaryMemberAction>) => run(fixture.d1, runLegendaryMemberAction(...args)),
    officer: (...args: [Parameters<typeof runLegendaryOfficerAction>[1], Parameters<typeof runLegendaryOfficerAction>[2], Parameters<typeof runLegendaryOfficerAction>[3]]) => run(fixture.d1, runLegendaryOfficerAction(undefined, ...args)),
  };

  const records = {
    markBench: (actor: { readonly member_id: string }, input: BenchInput) => run(fixture.d1, Effect.flatMap(LootRecordsStore, store => store.markBench(actor, input))),
    record: (actor: { readonly member_id: string }, input: IncidentInput) => run(fixture.d1, Effect.flatMap(LootRecordsStore, store => store.record(actor, input))),
  };

  function specSet(actor: Actor, input: CharacterSpecLeasedInput): Promise<CharacterSpecLeasedResult>;
  function specSet(actor: Actor, input: CharacterSpecInput): Promise<CharacterSpecResult>;
  function specSet(actor: Actor, input: CharacterSpecInput & { readonly runLease?: CharacterSpecRunLease | undefined }) {
    return run(fixture.d1, input.runLease === undefined ? characterSpecSet(actor, input) : characterSpecSet(actor, { ...input, runLease: input.runLease }));
  }

  const memberCommands = {
    characterList: (...args: Parameters<typeof characterList>) => run(fixture.d1, characterList(...args)),
    characterMain: (...args: Parameters<typeof characterMain>) => run(fixture.d1, characterMain(...args)),
    characterSpecSet: specSet,
  };

  const [onyx, amber] = await Promise.all([fixture.device("officer", PUBLISH_AT), fixture.device("standin", PUBLISH_AT)]);
  const raid1 = raidWindow(1, 0);

  for (let index = 1; index <= 6; index += 1) {
    const start = new Date(Date.parse("2026-09-03T17:00:00.000Z") + (index - 1) * DAY_MS).toISOString();
    const end = new Date(Date.parse("2026-09-03T19:00:00.000Z") + (index - 1) * DAY_MS).toISOString();
    const settled = new Date(Date.parse(end) + 7 * HOUR_MS).toISOString();
    db.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (?, 'History', ?, ?, 'Synthetic', 40, 'done', 1)").run(500 + index, start, end);
    db.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, settled_at) VALUES (?, 'settled', ?, ?, ?)").run(500 + index, settled, settled, settled);
  }

  function addRaid(id: number, dayOffset: number, title = "Onyx", seasonId?: number, hourOffset = 0): RaidTimes {
    const times = raidWindow(id, dayOffset, hourOffset);
    const activeSeason = seasonId ?? Number(db.prepare("SELECT id FROM qm_seasons WHERE status = 'open'").get()?.["id"]);
    db.prepare("INSERT INTO raids (id, title, starts_at, ends_at, instance, size, status, season_id) VALUES (?, ?, ?, ?, 'Synthetic', 40, 'done', ?)")
      .run(id, title, times.startIso, times.endIso, activeSeason);

    return times;
  }

  function markSettled(raidId: number, at: string) {
    db.prepare(`INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, settled_at)
      VALUES (?, 'settled', ?, ?, ?) ON CONFLICT (raid_id) DO UPDATE SET state = 'settled', settled_at = excluded.settled_at, updated_at = excluded.updated_at`)
      .run(raidId, at, at, at);
  }

  function setCredited(memberId: string, count: number) {
    db.prepare("DELETE FROM attendance WHERE member_id = ? AND raid_id BETWEEN 501 AND 506").run(memberId);

    for (let index = 1; index <= count; index += 1) {
      db.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, recorded_by, recorded_at) VALUES (?, ?, 'present', 90, 'officer', ?)")
        .run(500 + index, memberId, PUBLISH_AT);
    }
  }

  function addSecondChain(optIns: readonly string[]) {
    db.prepare("INSERT INTO qm_chains (id, slug, name, precursor_id) VALUES (2, ?, ?, ?)").run(SECOND_CHAIN_SLUG, SECOND_CHAIN_NAME, SECOND_CHAIN_ITEM);
    db.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
      VALUES (2, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Second synthetic chain', ?, ?)`).run(PUBLISH_AT, EFFECTIVE_AT);
    db.prepare("INSERT INTO qm_chain_activation VALUES (2, 'gm', ?, 'Synthetic checks')").run(PUBLISH_AT);

    for (const memberId of optIns) {
      db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (2, ?, 'opt_in', 'member', ?, ?)").run(memberId, memberId, PUBLISH_AT);
    }
  }

  function addMember(input: {
    readonly id: string;
    readonly first: string;
    readonly last: string;
    readonly joinedAt: string;
    readonly rank?: string;
    readonly className?: string;
    readonly spec?: string;
    readonly role?: string;
    readonly optIn?: boolean;
  }) {
    db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(input.id, input.id, input.rank ?? "raider", input.joinedAt);
    db.prepare("UPDATE qm_chain_member_history SET at = ? WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = ?)").run(input.joinedAt, input.id);
    db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, qm_changed_at, qm_changed_by, qm_change_seq) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'gm', 1)")
      .run(input.id, input.first, input.last, input.className ?? "warrior", input.spec ?? "arms", input.role ?? "melee", input.joinedAt);

    if (input.optIn === true) {
      db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, ?, 'opt_in', 'member', ?, ?)").run(input.id, input.id, input.joinedAt);
    }

    return `${input.first} ${input.last}`;
  }

  function setLeft(memberId: string, leftAt: string) {
    db.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(leftAt, memberId);
    db.prepare("UPDATE qm_chain_member_history SET at = ? WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = ?)").run(leftAt, memberId);
  }

  function rejoin(memberId: string, rejoinedAt: string) {
    db.prepare("UPDATE members SET left_at = NULL, joined_at = ? WHERE id = ?").run(rejoinedAt, memberId);
    db.prepare("UPDATE qm_chain_member_history SET at = ? WHERE id = (SELECT MAX(id) FROM qm_chain_member_history WHERE member_id = ?)").run(rejoinedAt, memberId);
  }

  function setLedgerClosing(seasonId: number, ledger: "ordinary" | "prized" | "offspec", updates: readonly { readonly memberId: string; readonly num: bigint; readonly den: bigint; readonly turn: number }[]) {
    for (const [index, entry] of updates.entries()) {
      db.prepare("UPDATE qm_accounts SET turn = ? WHERE season_id = ? AND ledger = ? AND member_id = ?")
        .run(100_000 + index, seasonId, ledger, entry.memberId);
    }

    for (const entry of updates) {
      db.prepare("UPDATE qm_accounts SET credit_num = ?, credit_den = ?, turn = ? WHERE season_id = ? AND ledger = ? AND member_id = ?")
        .run(String(entry.num), String(entry.den), entry.turn, seasonId, ledger, entry.memberId);
    }
  }

  function closingPrized(seasonId: number): readonly ClosingEntry[] {
    const raw = decodeAccountRows(fixture.rows("SELECT member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = ? AND ledger = 'prized' ORDER BY turn", seasonId));

    return raw.map(row => ({ memberId: row.member_id, balance: credit(BigInt(row.credit_num), BigInt(row.credit_den)), turn: row.turn }));
  }

  function activeEnrollees(at: string): readonly EnrolleeEntry[] {
    const limit = Date.parse(at);
    const raw = decodeMemberRows(fixture.rows("SELECT id, rank, left_at, joined_at FROM members"));

    return raw.flatMap(row => row.left_at === null && RAID_RANKS.has(row.rank) && Date.parse(row.joined_at) <= limit ? [{ memberId: row.id, joinedAt: row.joined_at }] : []);
  }

  function openingOrders(seasonId: number) {
    const row = fixture.rows("SELECT opening_order FROM qm_seasons WHERE id = ?", seasonId)[0];

    return decodeOpening(JSON.parse(decodeString(row?.["opening_order"])));
  }

  function openingPrized(seasonId: number): readonly string[] {
    return openingOrders(seasonId).prized;
  }

  function snapshotSeasonAccounts(seasonId: number) {
    return fixture.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = ? ORDER BY ledger, member_id", seasonId);
  }

  async function freeze(raid: RaidTimes, writer: { readonly deviceId: string; readonly installId: string } = { deviceId: onyx.id, installId: INSTALL_ONE }, at = raid.freezeIso) {
    const state = await fixture.data.state(writer.deviceId, at, { raidId: raid.id, installId: writer.installId, addonVersion: RELEASE });
    assert.equal(state.schema, 3);
    assert.equal(state.raid?.id, raid.id);

    return state;
  }

  async function rollover(name: string, now: string) {
    const currentId = Number(db.prepare("SELECT id FROM qm_seasons WHERE status = 'open'").get()?.["id"]);
    const beforeClosedAccounts = snapshotSeasonAccounts(currentId);
    const beforeClosedRevision = Number(db.prepare("SELECT ledger_revision FROM qm_seasons WHERE id = ?").get(currentId)?.["ledger_revision"]);
    const beforeClosedOpening = openingOrders(currentId);
    const expected = expectedOpening(closingPrized(currentId), activeEnrollees(now));
    const opened = await qm.startSeason({ member_id: "officer" }, { name, seed: `unused-${name}`, now });
    assert.equal(opened.outcome, "ok");
    const nextId = opened.value.season.id;
    assert.deepEqual(openingPrized(nextId), expected, `opening_order.prized for ${name}`);
    assert.equal(fixture.count(`SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = ${nextId} AND (credit_num <> '0' OR credit_den <> '1')`), 0, `zero credit in ${name}`);
    assert.deepEqual(snapshotSeasonAccounts(currentId), beforeClosedAccounts, `closed season ${currentId} accounts unchanged`);
    assert.equal(Number(db.prepare("SELECT ledger_revision FROM qm_seasons WHERE id = ?").get(currentId)?.["ledger_revision"]), beforeClosedRevision, `closed season ${currentId} revision unchanged`);
    assert.deepEqual(openingOrders(currentId), beforeClosedOpening, `closed season ${currentId} opening_order unchanged`);

    return { previousId: currentId, seasonId: nextId, expected };
  }

  async function assertChainPositions(state: AddonState, expected: ReadonlyMap<string, number>, checkAt?: string, chainIndex = 0, label = "season") {
    const chain = state.chains?.[chainIndex];
    assert.ok(chain, `Missing chain ${chainIndex} in ${label}`);
    const actual = chain.candidates.map(candidate => ({ memberId: candidate.member_id, position: candidate.position }));
    const sorted = actual.toSorted((left, right) => left.position - right.position);
    assert.deepEqual(actual, sorted, `candidates sorted by position in ${label}`);

    for (const candidate of chain.candidates) {
      assert.equal(candidate.position, expected.get(candidate.member_id), `${label} candidate ${candidate.member_id} position`);
    }

    if (checkAt !== undefined) {
      const slug = chainIndex === 0 ? "taldramir" : SECOND_CHAIN_SLUG;
      const view = await actions.read("gm", slug, undefined, 0, checkAt);
      assert.ok(view, `Missing read view in ${label}`);

      const activeRoster = new Set(decodeMemberRows(fixture.rows("SELECT id, rank, left_at, joined_at FROM members"))
        .flatMap(row => row.left_at === null && RAID_RANKS.has(row.rank) ? [row.id] : []));

      const activeExpected = new Map<string, number>();

      for (const [memberId] of [...expected.entries()].toSorted((left, right) => left[1] - right[1])) {
        if (activeRoster.has(memberId)) activeExpected.set(memberId, activeExpected.size + 1);
      }

      const mains = new Map(decodeMainRows(fixture.rows("SELECT c.member_id, c.first_name || ' ' || c.last_name AS name FROM characters c JOIN members m ON m.id = c.member_id WHERE m.left_at IS NULL AND c.is_main = 1 AND c.archived_at IS NULL")).map(row => [row.member_id, row.name]));

      for (const row of view.list) {
        if (mains.has(row.id)) assert.equal(row.position, activeExpected.get(row.id), `${label} read ${row.id} position`);
      }

      for (const candidate of chain.candidates) {
        const status = await actions.member({ memberId: candidate.member_id, now: checkAt, key: `status-${label}-${chainIndex}-${candidate.member_id}` }, slug, { action: "status" });
        assert.ok("status" in status);
        assert.equal(status.status.position?.position, activeExpected.get(candidate.member_id), `${label} member status ${candidate.member_id} position`);
      }
    }
  }

  return {
    fixture, db, qm, actions, records, memberCommands, onyx, amber, raid1,
    addRaid, markSettled, setCredited, addSecondChain, addMember, setLeft, rejoin,
    setLedgerClosing, closingPrized, activeEnrollees, openingPrized, openingOrders,
    snapshotSeasonAccounts, freeze, rollover, assertChainPositions,
  };
}

function toOracleMembers(state: AddonState, chainIndex = 0) {
  const chain = state.chains?.[chainIndex];
  assert.ok(chain);

  return chain.candidates.map(candidate => ({
    memberId: candidate.member_id,
    main: candidate.main,
    position: candidate.position,
    tier: candidate.tier,
    interested: candidate.interested,
    eligible: candidate.eligible,
    holder: candidate.holder,
    unresolved: candidate.unresolved,
  }));
}

function luaQuote(value: string): string {
  return JSON.stringify(value);
}

function buildLuaSpec(input: {
  readonly now: number;
  readonly source: string;
  readonly roster: readonly { readonly name: string; readonly online?: boolean }[];
  readonly steps: readonly string[];
}): string {
  const rosterLines = input.roster.map(entry => `{ name = ${luaQuote(entry.name)}, online = ${entry.online === false ? "false" : "true"} }`).join(", ");

  return `return { now = ${input.now}, source = ${luaQuote(input.source)}, boss = "Nythus", roster = { ${rosterLines} }, steps = {\n${input.steps.join(",\n")}\n} }\n`;
}

function compileGoSyncer(directory: string): string {
  const binary = join(directory, "syncer.test");
  execFileSync("go", ["-C", "tools/qm-uploader", "test", "-c", "-o", binary, "./internal/syncer"], { stdio: "inherit" });

  return binary;
}

function renderPackageWithGo(binary: string, directory: string, tag: string, state: AddonState): string {
  const source = join(directory, `state-${tag}.json`);
  const data = join(directory, `data-${tag}.lua`);
  writeFileSync(source, JSON.stringify(state));
  execFileSync(binary, ["-test.run", "^TestLegendaryRenderRaidPackage$"], {
    env: { ...process.env, QM_LEGENDARY_STATE: source, QM_LEGENDARY_DATA: data },
    stdio: "inherit",
  });

  return data;
}

function exportSavedWithGo(binary: string, directory: string, savedPath: string, tag: string, installId: string) {
  const payload = join(directory, `payload-${tag}.body`);
  execFileSync(binary, ["-test.run", "^TestLegendaryExportSavedRaidPayload$"], {
    env: { ...process.env, QM_LEGENDARY_SAVED: savedPath, QM_LEGENDARY_PAYLOAD: payload },
    stdio: "inherit",
  });

  return readLegendaryUpload(payload, installId, RELEASE);
}

test("Equal-credit closing prized turns break ties and stay fixed within the new season", async () => {
  const g = await openRolloverGuild();

  try {
    await g.freeze(g.raid1);
    g.markSettled(1, g.raid1.afterDeadlineIso);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m1", num: 1n, den: 2n, turn: 920 },
      { memberId: "m2", num: 1n, den: 2n, turn: 910 },
      { memberId: "m3", num: -1n, den: 2n, turn: 901 },
      { memberId: "m4", num: -1n, den: 2n, turn: 902 },
    ]);

    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    assert.ok(s2.expected.indexOf("m2") < s2.expected.indexOf("m1"));
    assert.ok(s2.expected.indexOf("m1") < s2.expected.indexOf("m3"));
    assert.ok(s2.expected.indexOf("m3") < s2.expected.indexOf("m4"));

    const preFreezeView = await g.actions.read("gm", "taldramir", undefined, 0, g.raid1.afterDeadlineIso);
    const positions = expectedPositions(s2.expected);

    assert.ok(preFreezeView && preFreezeView.list.length > 0);

    for (const row of preFreezeView.list) {
      assert.equal(row.position, positions.get(row.id), `pre-freeze read ${row.id} position`);
    }

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2);
    await g.assertChainPositions(state2, positions, raid2.freezeIso, 0, "season 2 raid 2");

    const present = new Map([NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4].map(name => [name, "online" as const]));
    const firstOffer = expectedOffer(toOracleMembers(state2), { roster: present, lootable: new Set(), possession: new Set(), passes: new Set(), taken: new Set() });
    assert.equal(firstOffer?.memberId, "m2");

    g.setLedgerClosing(s2.seasonId, "prized", [
      { memberId: "m2", num: -1n, den: 2n, turn: 999 },
      { memberId: "m4", num: 1n, den: 2n, turn: 1000 },
    ]);
    const raid3 = g.addRaid(3, 4);
    const state3 = await g.freeze(raid3);
    assert.deepEqual(g.openingPrized(s2.seasonId), s2.expected);
    await g.assertChainPositions(state3, positions, raid3.freezeIso, 0, "season 2 raid 3");
  } finally {
    g.fixture.database.close();
  }
});

test("Exact fractional prized credit ranks ahead of rounding ties at rollover", async () => {
  const g = await openRolloverGuild();

  try {
    const sixth = g.addMember({ id: "m6", first: "Fern", last: "Brook", joinedAt: "2026-09-11T00:00:00.000Z", optIn: true });
    assert.equal(sixth, "Fern Brook");
    g.db.exec(`INSERT INTO qm_accounts (season_id, ledger, member_id, turn)
      SELECT 1, ledger, 'm6', MAX(turn) + 1 FROM qm_accounts WHERE season_id = 1 GROUP BY ledger;`);
    g.db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm5', 'opt_in', 'member', 'm5', ?)").run(PUBLISH_AT);

    assert.equal(Number(6_004_799_503_160_661n) / Number(18_014_398_509_481_984n), 1 / 3);
    g.markSettled(1, g.raid1.afterDeadlineIso);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m1", num: 1n, den: 3n, turn: 950 },
      { memberId: "m2", num: 6_004_799_503_160_661n, den: 18_014_398_509_481_984n, turn: 910 },
      { memberId: "m3", num: 23n, den: 70n, turn: 905 },
      { memberId: "m4", num: -23n, den: 70n, turn: 960 },
      { memberId: "m5", num: -1n, den: 3n, turn: 902 },
      { memberId: "m6", num: 0n, den: 4n, turn: 901 },
    ]);

    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const ranked = s2.expected.filter(id => ["m1", "m2", "m3", "m4", "m5", "m6"].includes(id));
    assert.deepEqual(ranked, ["m1", "m2", "m3", "m6", "m4", "m5"]);

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2);
    await g.assertChainPositions(state2, expectedPositions(s2.expected), raid2.freezeIso, 0, "exact fractions");
  } finally {
    g.fixture.database.close();
  }
});

test("Successive season transitions inherit each prior closing prized ladder and late enrollees", async () => {
  const g = await openRolloverGuild();

  try {
    g.markSettled(1, g.raid1.afterDeadlineIso);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m2", num: 2n, den: 1n, turn: 901 },
      { memberId: "m3", num: 1n, den: 1n, turn: 902 },
      { memberId: "m1", num: -1n, den: 1n, turn: 903 },
      { memberId: "m4", num: -2n, den: 1n, turn: 904 },
    ]);
    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const raid2 = g.addRaid(2, 2);
    await g.assertChainPositions(await g.freeze(raid2), expectedPositions(s2.expected), raid2.freezeIso, 0, "S2 initial");

    g.addMember({ id: "m6", first: "Fern", last: "Brook", joinedAt: "2026-09-21T00:00:00.000Z", optIn: true });
    g.addMember({ id: "m7", first: "Gale", last: "Ridge", joinedAt: "2026-09-21T01:00:00.000Z", optIn: true });
    g.db.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (?, 'prized', 'm6', '1', '1', 52)").run(s2.seasonId);
    g.db.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (?, 'prized', 'm7', '0', '1', 51)").run(s2.seasonId);
    g.db.prepare(`INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id, result)
      VALUES (?, 2, 'Nythus', 'Late Prize', 1, 'delivered', 'gm', ?, 'm6', ?)`).run(s2.seasonId, "2026-09-21T02:00:00.000Z", JSON.stringify({
      ledger: "prized", contested: true, winnerId: "m6", entries: [{ memberId: "m6", before: { turn: 50 }, after: { turn: 52 } }],
    }));
    const raid3 = g.addRaid(3, 4);
    await g.assertChainPositions(await g.freeze(raid3), expectedPositions(s2.expected, ["m6", "m7"]), raid3.freezeIso, 0, "S2 with late enrollees");

    g.markSettled(2, raid2.afterDeadlineIso);
    g.markSettled(3, raid3.afterDeadlineIso);
    g.setLedgerClosing(s2.seasonId, "prized", [
      { memberId: "m6", num: 3n, den: 1n, turn: 950 },
      { memberId: "m4", num: 1n, den: 1n, turn: 940 },
      { memberId: "m2", num: -3n, den: 1n, turn: 900 },
    ]);
    const s3 = await g.rollover("Season 3", raid3.afterDeadlineIso);
    assert.equal(s3.expected[0], "m6");
    assert.equal(s3.expected[1], "m4");
    assert.equal(s3.expected.at(-1), "m2");
    const raid4 = g.addRaid(4, 6);
    await g.assertChainPositions(await g.freeze(raid4), expectedPositions(s3.expected), raid4.freezeIso, 0, "S3");

    g.markSettled(4, raid4.afterDeadlineIso);
    g.setLedgerClosing(s3.seasonId, "prized", [
      { memberId: "m1", num: 4n, den: 1n, turn: 999 },
      { memberId: "m6", num: -4n, den: 1n, turn: 900 },
    ]);
    const s4 = await g.rollover("Season 4", raid4.afterDeadlineIso);
    assert.equal(s4.expected[0], "m1");
    assert.equal(s4.expected.at(-1), "m6");
    const raid5 = g.addRaid(5, 8);
    await g.assertChainPositions(await g.freeze(raid5), expectedPositions(s4.expected), raid5.freezeIso, 0, "S4");
  } finally {
    g.fixture.database.close();
  }
});

test("Ordinary and offspec credits never alter seasonal Legendary rollover order", async () => {
  const g = await openRolloverGuild();

  try {
    g.markSettled(1, g.raid1.afterDeadlineIso);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m3", num: 1n, den: 1n, turn: 904 },
      { memberId: "m2", num: -1n, den: 1n, turn: 901 },
    ]);
    g.setLedgerClosing(1, "ordinary", [
      { memberId: "m2", num: 50n, den: 1n, turn: 901 },
      { memberId: "m3", num: -50n, den: 1n, turn: 999 },
    ]);
    g.setLedgerClosing(1, "offspec", [
      { memberId: "m4", num: 80n, den: 1n, turn: 901 },
      { memberId: "m3", num: -80n, den: 1n, turn: 999 },
    ]);

    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const allOrders = g.openingOrders(s2.seasonId);
    assert.equal(allOrders.ordinary[0], "m2");
    assert.equal(allOrders.offspec[0], "m4");
    assert.equal(allOrders.prized[0], "m3");
    assert.equal(allOrders.prized.at(-1), "m2");

    const raid2 = g.addRaid(2, 2);
    await g.assertChainPositions(await g.freeze(raid2), expectedPositions(s2.expected), raid2.freezeIso, 0, "ledger isolation");
  } finally {
    g.fixture.database.close();
  }
});

test("Contested fallback shifts the next season opening order and preserves item season mappings", async () => {
  const g = await openRolloverGuild({ optIns: ["m1", "m2", "m3"] });

  try {
    const s1Opening = g.openingPrized(1);
    const s1Expected = expectedPositions(s1Opening, ["m5"]);
    const state1 = await g.freeze(g.raid1);
    await g.assertChainPositions(state1, s1Expected, g.raid1.freezeIso, 0, "S1 before fallback");

    const m1OrdTurn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'ordinary' AND member_id = 'm1'")[0]?.["turn"]);
    const m2Turn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm2'")[0]?.["turn"]);
    const m3Turn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm3'")[0]?.["turn"]);
    const winner = m2Turn < m3Turn ? "m2" : "m3";
    const loser = winner === "m2" ? "m3" : "m2";
    const pair: readonly ("m2" | "m3")[] = [winner, loser];
    const nextTurn = g.fixture.maxTurn("prized") + 1;
    const source = "Creature-fb-1";
    const slot = `${source}:1`;
    const copyKey = `1:${source}:${BOUGH}:1`;
    const identity = { chain_id: 1, attempt: 1, slot_key: slot, copy_key: copyKey };
    const ring = { slot: "Creature-fb-1:2", item: "Season One Ring", itemId: 7101 };

    const wrap = raidEvent(g.raid1, 1);

    const events: RawEvent[] = [
      wrap(1, 100, { kind: "roster", members: [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.officer].map(name => ({ name, online: true })) }),
      wrap(2, 120, { kind: "loot_seen", boss: "Nythus", items: [{ item_id: BOUGH, name: BOUGH_NAME, quality: 4, slot_key: slot, source_guid: source, copy_key: copyKey, candidates: [NAMES.m1, NAMES.m2, NAMES.m3] }] }),
      wrap(3, 150, { ...identity, kind: "chain_start", roster_ref: `${INSTALL_ONE}:1`, loot_seen_ref: `${INSTALL_ONE}:2`, possession: [] }),
      wrap(4, 151, { ...identity, kind: "chain_offer", member_id: "m1", main: NAMES.m1, code: "AB23", offer_no: 1, window_sec: 60, deadline: g.raid1.startUnix + 211 }),
      wrap(5, 152, { ...identity, kind: "chain_reply", member_id: "m1", sender: NAMES.m1, code: "AB23", offer_no: 1, source: "addon", answer: "pass", received_at: g.raid1.startUnix + 152 }),
      wrap(6, 153, { ...identity, kind: "chain_offer", member_id: winner, main: NAMES[winner], code: "CD45", offer_no: 2, window_sec: 60, deadline: g.raid1.startUnix + 213 }),
      wrap(7, 154, { ...identity, kind: "chain_reply", member_id: winner, sender: NAMES[winner], code: "CD45", offer_no: 2, source: "addon", answer: "pass", received_at: g.raid1.startUnix + 154 }),
      wrap(8, 155, { ...identity, kind: "chain_offer", member_id: loser, main: NAMES[loser], code: "EF67", offer_no: 3, window_sec: 60, deadline: g.raid1.startUnix + 215 }),
      wrap(9, 156, { ...identity, kind: "chain_reply", member_id: loser, sender: NAMES[loser], code: "EF67", offer_no: 3, source: "addon", answer: "pass", received_at: g.raid1.startUnix + 156 }),
      wrap(10, 157, { ...identity, kind: "chain_exhausted" }),
      wrap(11, 200, { kind: "loot_seen", boss: "Two", items: [{ item_id: ring.itemId, name: ring.item, quality: 4, slot_key: ring.slot }] }),
      wrap(12, 230, { ...claims(12, 230, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }] }) }),
      wrap(13, 231, { ...award(13, 231, { ...ring, order: 1, boss: "Two", winner: NAMES.m1, revision: g.fixture.revision(), ledger: "ordinary", selectedGroup: "main", contested: false, claimants: [{ name: NAMES.m1, claim: "main", group: "main", included: true, credit_before: "0/1", turn_before: m1OrdTurn, credit_after: "0/1", turn_after: m1OrdTurn }] }) }),
      wrap(14, 232, { ...given(14, 232, NAMES.m1, ring) }),
      wrap(15, 300, { kind: "raid_end", final_rseq: 15, handoffs: [], copies: [copyKey] }),
    ];

    const stored = await g.fixture.data.storeEvents(g.onyx, INSTALL_ONE, events, g.raid1.uploadIso);
    assert.equal(stored.rejected, 0);
    const raid1b = g.addRaid(11, 0, "Amber", 1, 3);
    g.db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm2', 'leave', 'member', 'm2', ?)").run(g.raid1.uploadIso);
    g.db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm3', 'leave', 'member', 'm3', ?)").run(g.raid1.uploadIso);
    await g.fixture.settleAll(g.raid1.afterDeadlineIso);
    await g.freeze(raid1b, { deviceId: g.amber.id, installId: INSTALL_TWO });

    const fbSource = "Creature-fb-11";
    const fbSlot = `${fbSource}:1`;
    const fbKey = `11:${fbSource}:${BOUGH}:1`;
    const fbId = { chain_id: 1, attempt: 1, slot_key: fbSlot, copy_key: fbKey };

    const wrapB = raidEvent(raid1b, 1);

    const claimantRows = pair.map(member => ({
      name: NAMES[member],
      claim: "main" as const,
      group: "recruit main",
      included: true,
      credit_before: "0/1",
      turn_before: member === "m2" ? m2Turn : m3Turn,
      credit_after: member === winner ? "-1/2" : "1/2",
      turn_after: member === winner ? nextTurn : (member === "m2" ? m2Turn : m3Turn),
    }));

    const fbEvents: RawEvent[] = [
      wrapB(1, 100, { kind: "roster", members: [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.standin].map(name => ({ name, online: true })) }),
      wrapB(2, 120, { kind: "loot_seen", boss: "Nythus", items: [{ item_id: BOUGH, name: BOUGH_NAME, quality: 4, slot_key: fbSlot, source_guid: fbSource, copy_key: fbKey, candidates: [NAMES.m1, NAMES.m2, NAMES.m3] }] }),
      wrapB(3, 150, { ...fbId, kind: "chain_start", roster_ref: `${INSTALL_TWO}:1`, loot_seen_ref: `${INSTALL_TWO}:2`, possession: [] }),
      wrapB(4, 151, { ...fbId, kind: "chain_offer", member_id: "m1", main: NAMES.m1, code: "PQ23", offer_no: 1, window_sec: 60, deadline: raid1b.startUnix + 211 }),
      wrapB(5, 152, { ...fbId, kind: "chain_reply", member_id: "m1", sender: NAMES.m1, code: "PQ23", offer_no: 1, source: "addon", answer: "pass", received_at: raid1b.startUnix + 152 }),
      wrapB(6, 153, { ...fbId, kind: "chain_exhausted" }),
      wrapB(7, 180, { ...claims(7, 180, { slot: fbSlot, item: BOUGH_NAME, itemId: BOUGH, entries: [{ name: NAMES[winner], claim: "main" }, { name: NAMES[loser], claim: "main" }] }), ...fbId, opened_at: raid1b.startUnix + 150, closed_at: raid1b.startUnix + 180 }),
      wrapB(8, 181, { ...award(8, 181, { slot: fbSlot, item: BOUGH_NAME, itemId: BOUGH, order: 1, boss: "Nythus", winner: NAMES[winner], revision: g.fixture.revision(), ledger: "prized", contested: true, selectedGroup: "recruit main", claimants: claimantRows }), ...fbId }),
      wrapB(9, 182, { ...fbId, kind: "given", item_id: BOUGH, name: BOUGH_NAME, how: "master_loot", to: NAMES[winner] }),
      wrapB(10, 300, { kind: "raid_end", final_rseq: 10, handoffs: [], copies: [fbKey] }),
    ];

    assert.equal((await g.fixture.data.storeEvents(g.amber, INSTALL_TWO, fbEvents, raid1b.uploadIso)).rejected, 0);
    assert.equal((await g.fixture.settlement.settle(11, raid1b.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL })).outcome, "settled");
    assert.equal(g.fixture.rows("SELECT season_id FROM qm_items WHERE item_id = ?", BOUGH)[0]?.["season_id"], 1);

    const raid1c = g.addRaid(12, 1, "Onyx", 1);
    await g.assertChainPositions(await g.freeze(raid1c), s1Expected, raid1c.freezeIso, 0, "S1 after fallback");
    g.markSettled(12, raid1c.afterDeadlineIso);

    const s2 = await g.rollover("Season 2", raid1c.afterDeadlineIso);
    assert.equal(s2.expected[0], loser);
    assert.ok(s2.expected.indexOf(loser) < s2.expected.indexOf("m1"));
    assert.ok(s2.expected.indexOf("m1") < s2.expected.indexOf(winner));

    assert.equal(g.fixture.rows("SELECT season_id FROM qm_items WHERE item_id = ?", BOUGH)[0]?.["season_id"], 1);

    const mapped = await g.qm.mapItemSeason({ member_id: "officer" }, { refs: [{ itemId: BOUGH }], season: "Season 2", now: raid1c.afterDeadlineIso });
    assert.equal(mapped.outcome, "ok");
    assert.equal(g.fixture.rows("SELECT season_id FROM qm_items WHERE item_id = ?", BOUGH)[0]?.["season_id"], s2.seasonId);

    g.db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7102, 'Old Cloak', 4, 'ordinary', 1) ON CONFLICT DO NOTHING").run();
    const raid2 = g.addRaid(2, 3);
    const state2 = await g.freeze(raid2);
    assert.ok(state2.item_seasons.some(entry => "item_id" in entry && entry.item_id === 7102 && entry.season_id === 1));
    await g.assertChainPositions(state2, expectedPositions(s2.expected), raid2.freezeIso, 0, "S2 after fallback");
  } finally {
    g.fixture.database.close();
  }
});

test("Absent, rejoin, main and spec changes keep the member's seasonal Legendary position", async () => {
  const g = await openRolloverGuild();

  try {
    g.setCredited("m1", 6);
    g.setCredited("m2", 6);
    g.setCredited("m3", 6);
    g.setCredited("m4", 6);
    g.markSettled(1, g.raid1.afterDeadlineIso);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m1", num: 3n, den: 1n, turn: 901 },
      { memberId: "m2", num: 2n, den: 1n, turn: 902 },
      { memberId: "m3", num: 1n, den: 1n, turn: 903 },
      { memberId: "m4", num: 0n, den: 1n, turn: 904 },
    ]);
    g.setLeft("m2", "2026-09-19T00:00:00.000Z");

    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const positions = expectedPositions(s2.expected);
    assert.equal(positions.get("m1"), 1);
    assert.equal(positions.get("m2"), 2);
    assert.equal(positions.get("m3"), 3);

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2);
    assert.equal(state2.chains?.[0]?.candidates.some(row => row.member_id === "m2"), false);
    await g.assertChainPositions(state2, positions, raid2.freezeIso, 0, "S2 with departed m2");

    const absentOffer = expectedOffer(toOracleMembers(state2), {
      roster: new Map([[NAMES.m3, "online"], [NAMES.m4, "online"]]),
      lootable: new Set(), possession: new Set(), passes: new Set(), taken: new Set(),
    });

    assert.equal(absentOffer?.memberId, "m3");
    g.markSettled(2, raid2.afterDeadlineIso);

    g.addMember({ id: "m6", first: "Fern", last: "Brook", joinedAt: "2026-09-21T00:00:00.000Z", optIn: true });
    g.rejoin("m2", "2026-09-21T12:00:00.000Z");

    assert.equal((await g.memberCommands.characterMain({ member_id: "m1" }, { firstName: "Ash", lastName: "Grove", now: "2026-09-21T13:00:00.000Z" })).outcome, "main_set");
    const m3Chars = await g.memberCommands.characterList({ member_id: "m3" });
    const m3Main = m3Chars?.characters.find(row => row.isMain);
    assert.ok(m3Main);
    const version = await characterVersion(m3Main);

    const specResult = await g.memberCommands.characterSpecSet({ member_id: "m3" }, {
      characterId: m3Main.id, spec: "protection", expectedVersion: version,
      call: { requestId: "req-spec-1", callId: "call-spec-1", arguments: "{}" }, now: "2026-09-21T13:05:00.000Z",
    });

    assert.equal(specResult.outcome, "updated");

    const raid3 = g.addRaid(3, 4);
    const state3 = await g.freeze(raid3);
    const withLate = expectedPositions(s2.expected, ["m6"]);
    await g.assertChainPositions(state3, withLate, raid3.freezeIso, 0, "S2 after rejoin and main/spec changes");
    const c1 = state3.chains?.[0]?.candidates.find(row => row.member_id === "m1");
    const c2 = state3.chains?.[0]?.candidates.find(row => row.member_id === "m2");
    const c3 = state3.chains?.[0]?.candidates.find(row => row.member_id === "m3");
    assert.equal(c1?.main, ALT_OF_M1);
    assert.equal(c1?.eligible, false);
    assert.equal(c1?.position, 1);
    assert.equal(c2?.position, 2);
    assert.equal(c2?.eligible, true);
    assert.equal(c3?.position, 3);
    assert.equal(c3?.eligible, false);
    assert.ok((c2?.position ?? 99) < (withLate.get("m6") ?? 0));

    assert.equal((await g.memberCommands.characterMain({ member_id: "m1" }, { firstName: "Alder", lastName: "Stone", now: new Date(Date.parse(raid3.freezeIso) + MINUTE_MS).toISOString() })).outcome, "locked");
    g.markSettled(3, raid3.afterDeadlineIso);
    assert.equal((await g.memberCommands.characterMain({ member_id: "m1" }, { firstName: "Alder", lastName: "Stone", now: "2026-09-23T10:00:00.000Z" })).outcome, "main_set");
    const snapshot3 = await run(g.fixture.d1, legendaryRaidSnapshot(3));
    assert.equal(snapshot3?.chains[0]?.candidates.find(row => row.member_id === "m1")?.main, ALT_OF_M1);
    const raid4 = g.addRaid(4, 6);
    const state4 = await g.freeze(raid4);
    assert.equal(state4.chains?.[0]?.candidates.find(row => row.member_id === "m1")?.eligible, true);
    assert.equal(state4.chains?.[0]?.candidates.find(row => row.member_id === "m1")?.position, 1);
  } finally {
    g.fixture.database.close();
  }
});

test("Recruit qualification persists across rollover and gates offers ahead of position", async () => {
  const g = await openRolloverGuild();

  try {
    g.setCredited("m1", 5);
    g.setCredited("m2", 6);
    g.markSettled(1, g.raid1.afterDeadlineIso);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m1", num: 5n, den: 1n, turn: 901 },
      { memberId: "m2", num: -1n, den: 1n, turn: 902 },
    ]);

    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const positions = expectedPositions(s2.expected);
    assert.equal(positions.get("m1"), 1);

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2);
    await g.assertChainPositions(state2, positions, raid2.freezeIso, 0, "S2 recruit raid");
    assert.equal(state2.chains?.[0]?.candidates.find(row => row.member_id === "m1")?.tier, "recruit");
    assert.equal(state2.chains?.[0]?.candidates.find(row => row.member_id === "m2")?.tier, "qualified");

    const offer2 = expectedOffer(toOracleMembers(state2), {
      roster: new Map([[NAMES.m1, "online"], [NAMES.m2, "online"]]),
      lootable: new Set(), possession: new Set(), passes: new Set(), taken: new Set(),
    });

    assert.equal(offer2?.memberId, "m2");

    const benched = await g.records.markBench({ member_id: "officer" }, { raidId: 2, memberId: "m1", fromMinute: 0, toMinute: 90, now: raid2.uploadIso });
    assert.equal(benched.outcome, "marked");
    g.markSettled(2, raid2.afterDeadlineIso);

    const raid3 = g.addRaid(3, 4);
    const state3 = await g.freeze(raid3);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === "m1")?.tier, "qualified");
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === "m1")?.position, 1);

    const offer3 = expectedOffer(toOracleMembers(state3), {
      roster: new Map([[NAMES.m1, "online"], [NAMES.m2, "online"]]),
      lootable: new Set(), possession: new Set(), passes: new Set(), taken: new Set(),
    });

    assert.equal(offer3?.memberId, "m1");
  } finally {
    g.fixture.database.close();
  }
});

test("Multiple active chains and simultaneous crews share one seasonal Legendary order", async () => {
  const g = await openRolloverGuild();

  try {
    g.addSecondChain(["m1", "m2", "m3", "m4"]);
    g.markSettled(1, g.raid1.afterDeadlineIso);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m4", num: 3n, den: 1n, turn: 901 },
      { memberId: "m2", num: 2n, den: 1n, turn: 902 },
      { memberId: "m1", num: 1n, den: 1n, turn: 903 },
      { memberId: "m3", num: -1n, den: 1n, turn: 904 },
    ]);

    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const positions = expectedPositions(s2.expected);
    const onyxRaid = g.addRaid(2, 2, "Onyx");
    const amberRaid = g.addRaid(3, 2, "Amber");

    const [onyxState, amberState] = await Promise.all([
      g.freeze(onyxRaid, { deviceId: g.onyx.id, installId: INSTALL_ONE }),
      g.freeze(amberRaid, { deviceId: g.amber.id, installId: INSTALL_TWO }),
    ]);

    assert.equal(onyxState.chains?.length, 2);
    assert.equal(amberState.chains?.length, 2);
    await g.assertChainPositions(onyxState, positions, onyxRaid.freezeIso, 0, "onyx chain 1");
    await g.assertChainPositions(onyxState, positions, onyxRaid.freezeIso, 1, "onyx chain 2");
    await g.assertChainPositions(amberState, positions, undefined, 0, "amber chain 1");
    await g.assertChainPositions(amberState, positions, undefined, 1, "amber chain 2");

    const onyxWalk = buildChainWalkEvents({ raid: onyxRaid, seasonId: s2.seasonId, installId: INSTALL_ONE, rosterNames: [NAMES.m4, NAMES.m2], winner: { memberId: "m4", main: NAMES.m4 }, delivered: true });
    const amberWalk = buildChainWalkEvents({ raid: amberRaid, seasonId: s2.seasonId, installId: INSTALL_TWO, rosterNames: [NAMES.m4, NAMES.m1], winner: { memberId: "m4", main: NAMES.m4 }, delivered: true });
    const accountsBefore = g.snapshotSeasonAccounts(s2.seasonId);
    assert.equal((await g.fixture.data.storeEvents(g.amber, INSTALL_TWO, amberWalk.events, amberRaid.uploadIso)).rejected, 0);
    assert.equal((await g.fixture.data.storeEvents(g.onyx, INSTALL_ONE, onyxWalk.events, onyxRaid.uploadIso)).rejected, 0);
    assert.equal(g.fixture.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'duplicate_holder'"), 1);
    assert.deepEqual(g.snapshotSeasonAccounts(s2.seasonId), accountsBefore);

    const nextRaid = g.addRaid(4, 4, "Onyx");
    const nextState = await g.freeze(nextRaid);
    assert.equal(nextState.chains?.[0]?.candidates.find(row => row.member_id === "m4")?.holder, true);
    assert.equal(nextState.chains?.[1]?.candidates.find(row => row.member_id === "m4")?.holder, false);
    assert.equal(nextState.chains?.[1]?.candidates.find(row => row.member_id === "m4")?.position, positions.get("m4"));

    const chain2Offer = expectedOffer(toOracleMembers(nextState, 1), {
      roster: new Map([[NAMES.m4, "online"], [NAMES.m2, "online"]]),
      lootable: new Set(), possession: new Set(), passes: new Set(), taken: new Set(),
    });

    assert.equal(chain2Offer?.memberId, "m4");
  } finally {
    g.fixture.database.close();
  }
});

test("Unresolved awards and holders persist across rollover until resolved", async () => {
  const g = await openRolloverGuild();

  try {
    g.addSecondChain(["m1", "m2", "m3", "m4"]);
    await g.freeze(g.raid1);
    const s1First = g.openingPrized(1).find(id => ["m1", "m2", "m3", "m4"].includes(id));
    const s1Second = g.openingPrized(1).find(id => ["m1", "m2", "m3", "m4"].includes(id) && id !== s1First);
    const s1Third = g.openingPrized(1).find(id => ["m1", "m2", "m3", "m4"].includes(id) && id !== s1First && id !== s1Second);
    assert.ok(s1First && s1Second && s1Third);

    const nameOf = (id: string) => Match.value(id).pipe(
      Match.when("m1", () => NAMES.m1),
      Match.when("m2", () => NAMES.m2),
      Match.when("m3", () => NAMES.m3),
      Match.orElse(() => NAMES.m4),
    );

    const raid1b = g.addRaid(11, 0, "Amber", 1, 3);
    await g.freeze(raid1b, { deviceId: g.amber.id, installId: INSTALL_TWO });
    const raid1c = g.addRaid(12, 1, "Onyx", 1);
    await g.freeze(raid1c, { deviceId: g.onyx.id, installId: "install-one-b-0123456" });

    const delivered = buildChainWalkEvents({ raid: g.raid1, seasonId: 1, installId: INSTALL_ONE, rosterNames: [nameOf(s1First)], winner: { memberId: s1First, main: nameOf(s1First) }, delivered: true });
    const unresolved = buildChainWalkEvents({ raid: raid1b, seasonId: 1, installId: INSTALL_TWO, rosterNames: [nameOf(s1Second)], winner: { memberId: s1Second, main: nameOf(s1Second) }, delivered: false, includeRaidEnd: true });
    const lateReceipt = buildChainWalkEvents({ raid: raid1c, seasonId: 1, installId: "install-one-b-0123456", chainId: 2, itemId: SECOND_CHAIN_ITEM, itemName: SECOND_CHAIN_NAME, rosterNames: [nameOf(s1Third)], winner: { memberId: s1Third, main: nameOf(s1Third) }, delivered: false, includeRaidEnd: false });

    assert.equal((await g.fixture.data.storeEvents(g.onyx, INSTALL_ONE, delivered.events, g.raid1.uploadIso)).rejected, 0);
    assert.equal((await g.fixture.data.storeEvents(g.amber, INSTALL_TWO, unresolved.events, raid1b.uploadIso)).rejected, 0);
    assert.equal((await g.fixture.data.storeEvents(g.onyx, "install-one-b-0123456", lateReceipt.events, raid1c.uploadIso)).rejected, 0);
    await g.fixture.settleAll(g.raid1.afterDeadlineIso);
    await g.fixture.settlement.settle(11, raid1b.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL });
    await g.fixture.settlement.settle(12, raid1c.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL });

    g.setLedgerClosing(1, "prized", [
      { memberId: s1Second, num: 3n, den: 1n, turn: 901 },
      { memberId: s1First, num: 2n, den: 1n, turn: 902 },
      { memberId: s1Third, num: 1n, den: 1n, turn: 903 },
    ]);
    const s2 = await g.rollover("Season 2", raid1c.afterDeadlineIso);
    const positions = expectedPositions(s2.expected);
    const raid2 = g.addRaid(2, 3);
    const state2 = await g.freeze(raid2);
    await g.assertChainPositions(state2, positions, raid2.freezeIso, 0, "S2 with holder and unresolved");
    assert.equal(state2.chains?.[0]?.candidates.find(row => row.member_id === s1First)?.holder, true);
    assert.equal(state2.chains?.[0]?.candidates.find(row => row.member_id === s1Second)?.unresolved, true);
    assert.equal(state2.chains?.[1]?.candidates.find(row => row.member_id === s1Third)?.unresolved, true);

    const holderId = decodePositiveInt(g.fixture.rows("SELECT id FROM qm_chain_active_holders WHERE chain_id = 1 AND member_id = ?", s1First)[0]?.["id"]);
    const resolveAt = "2026-09-21T20:00:00.000Z";
    await g.actions.member({ memberId: s1First, now: resolveAt, key: "void-confirm" }, "taldramir", { action: "confirm_void", record: holderId });
    await g.actions.officer({ memberId: "gm", now: resolveAt, key: "void-apply" }, "taldramir", { action: "holder_void", record: holderId, reason: "Synthetic void" });
    await g.actions.member({ memberId: s1Second, now: resolveAt, key: "nr-member" }, "taldramir", { action: "non_receipt", copy: unresolved.key });
    await g.actions.officer({ memberId: "gm", now: resolveAt, key: "nr-officer" }, "taldramir", { action: "non_receipt", copy: unresolved.key, reason: "Synthetic non-receipt" });

    const tail: RawEvent[] = [
      { seq: lateReceipt.nextSeq, rseq: lateReceipt.nextSeq, at: raid1c.startUnix + 200, kind: "given", chain_id: 2, attempt: 1, slot_key: lateReceipt.slot, copy_key: lateReceipt.key, item_id: SECOND_CHAIN_ITEM, name: SECOND_CHAIN_NAME, how: "master_loot", to: nameOf(s1Third), raid_id: 12, package_id: "p12-1", snapshot_id: "snapshot-12" },
      { seq: lateReceipt.nextSeq + 1, rseq: lateReceipt.nextSeq + 1, at: raid1c.endUnix, kind: "raid_end", final_rseq: lateReceipt.nextSeq + 1, handoffs: [], copies: [lateReceipt.key], raid_id: 12, package_id: "p12-1", snapshot_id: "snapshot-12" },
    ];

    assert.equal((await g.fixture.data.storeEvents(g.onyx, "install-one-b-0123456", tail, resolveAt)).rejected, 0);

    const raid3 = g.addRaid(3, 5);
    const state3 = await g.freeze(raid3);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === s1First)?.holder, false);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === s1First)?.position, positions.get(s1First));
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === s1Second)?.unresolved, false);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === s1Second)?.position, positions.get(s1Second));
    assert.equal(state3.chains?.[1]?.candidates.find(row => row.member_id === s1Third)?.holder, true);
    assert.equal(state3.chains?.[1]?.candidates.find(row => row.member_id === s1Third)?.unresolved, false);
  } finally {
    g.fixture.database.close();
  }
});

test("Pending season awards block rollover and guarded retries stay atomic and idempotent", async () => {
  let injectRevisionRace = false;

  const g = await openRolloverGuild({
    db: raw => ({
      prepare: query => raw.prepare(query),
      async batch(statements) {
        if (injectRevisionRace) {
          injectRevisionRace = false;
          await raw.prepare("UPDATE qm_seasons SET ledger_revision = ledger_revision + 1 WHERE status = 'open'").run();
        }

        assert.ok(raw.batch);

        return await raw.batch(statements);
      },
    }),
  });

  try {
    assert.equal((await g.qm.startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: g.raid1.uploadIso })).outcome, "waiting");

    await g.freeze(g.raid1);
    const walk = buildChainWalkEvents({ raid: g.raid1, seasonId: 1, installId: INSTALL_ONE, rosterNames: [NAMES.m1], winner: { memberId: "m1", main: NAMES.m1 }, delivered: true });
    await g.fixture.data.storeEvents(g.onyx, INSTALL_ONE, walk.events, g.raid1.uploadIso);
    assert.ok(await g.qm.pendingSeasonAwards(g.raid1.afterDeadlineIso) > 0);
    assert.equal((await g.qm.startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: g.raid1.afterDeadlineIso })).outcome, "waiting");
    await g.fixture.settleAll(g.raid1.afterDeadlineIso);

    injectRevisionRace = true;
    assert.equal((await g.qm.startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: g.raid1.afterDeadlineIso })).outcome, "waiting");
    assert.equal(g.fixture.count("SELECT COUNT(*) AS n FROM qm_seasons"), 1);

    g.db.exec("CREATE TEMP TRIGGER fail_rollover BEFORE INSERT ON qm_accounts BEGIN SELECT RAISE(ABORT, 'Transient write abort'); END");

    try {
      await assert.rejects(g.qm.startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: g.raid1.afterDeadlineIso }), /Transient write abort/u);
    } finally {
      g.db.exec("DROP TRIGGER fail_rollover");
    }

    assert.equal(g.fixture.count("SELECT COUNT(*) AS n FROM qm_seasons"), 1);
    g.setLedgerClosing(1, "prized", [
      { memberId: "m2", num: 2n, den: 1n, turn: 901 },
      { memberId: "m1", num: -2n, den: 1n, turn: 902 },
    ]);
    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);

    assert.equal((await g.qm.startSeason({ member_id: "officer" }, { name: "Season 2", seed: "unused", now: g.raid1.afterDeadlineIso })).outcome, "already_open");
    assert.equal((await g.qm.startSeason({ member_id: "officer" }, { name: "Test", seed: "unused", now: g.raid1.afterDeadlineIso })).outcome, "name_taken");

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2, { deviceId: g.onyx.id, installId: "install-one-s2-012345" });
    const positions = expectedPositions(s2.expected);
    await g.assertChainPositions(state2, positions, raid2.freezeIso, 0, "S2 retry");
    const unmapped = { slot: "Creature-unmap:1", item: "Unmapped Belt", itemId: 7301 };
    const m1Ord = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = ? AND ledger = 'ordinary' AND member_id = 'm1'", s2.seasonId)[0]?.["turn"]);
    const m2Ord = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = ? AND ledger = 'ordinary' AND member_id = 'm2'", s2.seasonId)[0]?.["turn"]);
    const ordWin = m1Ord < m2Ord ? "m1" : "m2";
    const ordLose = ordWin === "m1" ? "m2" : "m1";
    const ordWinName = ordWin === "m1" ? NAMES.m1 : NAMES.m2;
    const ordLoseName = ordLose === "m1" ? NAMES.m1 : NAMES.m2;
    const nextOrd = Number(g.fixture.rows("SELECT MAX(turn) AS turn FROM qm_accounts WHERE season_id = ? AND ledger = 'ordinary'", s2.seasonId)[0]?.["turn"]) + 1;
    const rev2 = g.fixture.revision();

    const wrap2 = raidEvent(raid2, s2.seasonId);

    await g.fixture.data.storeEvents(g.onyx, "install-one-s2-012345", [
      wrap2(1, 100, { kind: "roster", members: [NAMES.m1, NAMES.m2].map(name => ({ name, online: true })) }),
      wrap2(2, 120, { kind: "loot_seen", boss: "One", items: [{ item_id: unmapped.itemId, name: unmapped.item, quality: 4, slot_key: unmapped.slot }] }),
      wrap2(3, 150, { kind: "claims", slot_key: unmapped.slot, batch_id: "b-unmap", item_id: unmapped.itemId, name: unmapped.item, opened_at: raid2.startUnix + 120, closed_at: raid2.startUnix + 150, closed_by: "timer", multi_slot: false, entries: [{ name: NAMES.m1, claim: "main", source: "addon", at: raid2.startUnix + 140, reason: "" }, { name: NAMES.m2, claim: "main", source: "addon", at: raid2.startUnix + 141, reason: "" }] }),
      wrap2(4, 151, { kind: "award", slot_key: unmapped.slot, item_id: unmapped.itemId, name: unmapped.item, boss: "One", order: 1, season_id: s2.seasonId, ledger_revision: rev2, winner: ordWinName, ledger: "ordinary", selected_group: "main", contested: true, passes: [], claimants: [{ name: ordWinName, claim: "main", group: "main", included: true, credit_before: "0/1", turn_before: ordWin === "m1" ? m1Ord : m2Ord, credit_after: "-1/2", turn_after: nextOrd }, { name: ordLoseName, claim: "main", group: "main", included: true, credit_before: "0/1", turn_before: ordLose === "m1" ? m1Ord : m2Ord, credit_after: "1/2", turn_after: ordLose === "m1" ? m1Ord : m2Ord }] }),
      wrap2(5, 152, { kind: "given", slot_key: unmapped.slot, item_id: unmapped.itemId, name: unmapped.item, to: ordWinName, how: "master_loot" }),
      wrap2(6, 300, { kind: "raid_end", final_rseq: 6, handoffs: [], copies: [] }),
    ], raid2.uploadIso);

    assert.equal((await g.fixture.settlement.settle(2, raid2.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL })).outcome, "waiting");
    assert.equal((await g.qm.startSeason({ member_id: "officer" }, { name: "Season 3", seed: "unused", now: raid2.afterDeadlineIso })).outcome, "waiting");
    assert.equal((await g.qm.mapItemSeason({ member_id: "officer" }, { refs: [{ itemId: unmapped.itemId }], season: "Season 2", now: raid2.afterDeadlineIso })).outcome, "ok");
    assert.equal((await g.fixture.settlement.settle(2, raid2.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL })).outcome, "settled");
    await g.rollover("Season 3", raid2.afterDeadlineIso);

    const dumpDir = mkdtempSync(join(tmpdir(), "legendary-rollover-db-"));

    try {
      const file = join(dumpDir, "state.sqlite");
      writeFileSync(file, g.db.serialize());
      const disk = new DatabaseSync(file);

      try {
        const d1 = new SqliteD1(disk);
        await run(d1, replayLegendaryRaid(2, raid2.afterDeadlineIso));
        const snap = await run(d1, raidSnapshot({ id: 2, startsAt: raid2.startIso }, raid2.freezeIso));
        assert.deepEqual(snap?.legendary?.chains[0]?.candidates.map(row => row.member_id), state2.chains?.[0]?.candidates.map(row => row.member_id));
      } finally {
        disk.close();
      }
    } finally {
      rmSync(dumpDir, { recursive: true, force: true });
    }
  } finally {
    g.fixture.database.close();
  }
});

test("A corrected opening supplied before the first award sets the new list and preserves the prior raid", async () => {
  const g = await openRolloverGuild();

  try {
    const original = await g.freeze(g.raid1);
    const season = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const closed = g.snapshotSeasonAccounts(1);
    const corrected = season.expected.toReversed();
    assert.notDeepEqual(corrected, season.expected);

    g.db.prepare("UPDATE qm_seasons SET opening_order = json_set(opening_order, '$.prized', json(?)) WHERE id = ?")
      .run(JSON.stringify(corrected), season.seasonId);
    g.db.prepare("UPDATE qm_accounts SET turn = turn + ? WHERE season_id = ? AND ledger = 'prized'")
      .run(corrected.length, season.seasonId);

    for (const [index, member] of corrected.entries()) {
      g.db.prepare("UPDATE qm_accounts SET turn = ? WHERE season_id = ? AND ledger = 'prized' AND member_id = ?")
        .run(index + 1, season.seasonId, member);
    }

    const next = g.addRaid(2, 2);
    await g.assertChainPositions(await g.freeze(next), expectedPositions(corrected), next.freezeIso);
    assert.deepEqual((await run(g.fixture.d1, legendaryRaidSnapshot(1)))?.chains, original.chains);
    assert.deepEqual(g.snapshotSeasonAccounts(1), closed);
  } finally {
    g.fixture.database.close();
  }
});

test("Recruit who joins and leaves before the first freeze reserves a place ahead of later recruits", async () => {
  const g = await openRolloverGuild();

  try {
    g.addMember({ id: "pre_gone", first: "Prior", last: "Gone", joinedAt: "2026-09-12T00:00:00.000Z", rank: "trial", optIn: true });
    g.setLeft("pre_gone", "2026-09-13T00:00:00.000Z");
    g.addMember({ id: "pre_return", first: "Prior", last: "Return", joinedAt: "2026-09-12T06:00:00.000Z", rank: "trial", optIn: true });
    g.setLeft("pre_return", "2026-09-13T06:00:00.000Z");

    g.markSettled(1, g.raid1.afterDeadlineIso);
    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    assert.equal(s2.expected.includes("pre_gone"), false);
    assert.equal(s2.expected.includes("pre_return"), false);

    g.addMember({ id: "rec_a", first: "Recruit", last: "Alpha", joinedAt: "2026-09-19T12:00:00.000Z", rank: "trial", optIn: true });
    g.setLeft("rec_a", "2026-09-19T18:00:00.000Z");
    g.addMember({ id: "rec_b", first: "Recruit", last: "Beta", joinedAt: "2026-09-20T00:00:00.000Z", rank: "trial", optIn: true });
    g.rejoin("pre_return", "2026-09-20T06:00:00.000Z");
    g.setLeft("pre_return", "2026-09-20T08:00:00.000Z");

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2);
    const expected = expectedPositions(s2.expected, ["rec_a", "rec_b", "pre_return"]);
    assert.equal(state2.chains?.[0]?.candidates.some(row => row.member_id === "pre_gone"), false);
    assert.equal(state2.chains?.[0]?.candidates.some(row => row.member_id === "rec_a"), false);
    assert.equal(state2.chains?.[0]?.candidates.some(row => row.member_id === "pre_return"), false);
    assert.equal(state2.chains?.[0]?.candidates.find(row => row.member_id === "rec_b")?.position, expected.get("rec_b"));
    assert.deepEqual(g.fixture.rows("SELECT season_id FROM qm_accounts WHERE member_id = 'rec_a'"), []);

    const view2 = await g.actions.read("gm", "taldramir", undefined, 0, raid2.freezeIso);
    assert.equal(view2?.list.some(row => row.id === "rec_a"), false);
    assert.equal(view2?.list.find(row => row.id === "rec_b")?.position, (expected.get("rec_b") ?? 0) - 1);

    g.rejoin("rec_a", "2026-09-21T00:00:00.000Z");
    g.rejoin("pre_return", "2026-09-21T06:00:00.000Z");
    const raid3 = g.addRaid(3, 4);
    const state3 = await g.freeze(raid3);
    await g.assertChainPositions(state3, expected, raid3.freezeIso, 0, "S2 after absent recruits return");
    assert.equal(state3.chains?.[0]?.candidates.some(row => row.member_id === "pre_gone"), false);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === "rec_a")?.position, expected.get("rec_a"));
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === "rec_b")?.position, expected.get("rec_b"));
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === "pre_return")?.position, expected.get("pre_return"));
  } finally {
    g.fixture.database.close();
  }
});

test("A corrected opening supplied after the first freeze and before the first award updates only later freezes", async () => {
  const g = await openRolloverGuild();

  try {
    const raid1State = await g.freeze(g.raid1);
    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const closed = g.snapshotSeasonAccounts(1);

    g.addMember({ id: "late_1", first: "Late", last: "One", joinedAt: "2026-09-19T12:00:00.000Z", rank: "trial", optIn: true });
    const raid2 = g.addRaid(2, 2);
    const raid2State = await g.freeze(raid2);
    await g.assertChainPositions(raid2State, expectedPositions(s2.expected, ["late_1"]), raid2.freezeIso, 0, "S2 initial freeze");
    const raid2Before = JSON.stringify(raid2State.chains);

    const corrected = s2.expected.toReversed();
    assert.notDeepEqual(corrected, s2.expected);
    g.db.prepare("UPDATE qm_seasons SET opening_order = json_set(opening_order, '$.prized', json(?)) WHERE id = ?")
      .run(JSON.stringify(corrected), s2.seasonId);
    const raid3 = g.addRaid(3, 4);
    await assert.rejects(() => g.freeze(raid3), /starting prized ledger turns/u);
    assert.equal(g.fixture.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots WHERE raid_id = 3"), 0);

    g.db.prepare("UPDATE qm_accounts SET turn = turn + ? WHERE season_id = ? AND ledger = 'prized'")
      .run(corrected.length, s2.seasonId);

    for (const [index, member] of corrected.entries()) {
      g.db.prepare("UPDATE qm_accounts SET turn = ? WHERE season_id = ? AND ledger = 'prized' AND member_id = ?")
        .run(index + 1, s2.seasonId, member);
    }

    const raid3State = await g.freeze(raid3);
    await g.assertChainPositions(raid3State, expectedPositions(corrected, ["late_1"]), raid3.freezeIso, 0, "S2 after pre-award correction");
    assert.equal(JSON.stringify((await run(g.fixture.d1, legendaryRaidSnapshot(2)))?.chains), raid2Before);
    assert.deepEqual((await run(g.fixture.d1, legendaryRaidSnapshot(1)))?.chains, raid1State.chains);
    assert.deepEqual(g.snapshotSeasonAccounts(1), closed);

    g.db.prepare(`INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id, result)
      VALUES (?, 3, 'Nythus', 'Crown', 1, 'delivered', 'gm', ?, 'm1', '{"ledger":"prized","contested":false,"winnerId":"m1","entries":[]}')`)
      .run(s2.seasonId, raid3.uploadIso);
    assert.throws(() => g.db.prepare("UPDATE qm_seasons SET opening_order = json_set(opening_order, '$.prized', json(?)) WHERE id = ?")
      .run(JSON.stringify(s2.expected), s2.seasonId), /Opening order cannot change after season awards/u);
  } finally {
    g.fixture.database.close();
  }
});

test("Corrections before delivery affect the next opening while post-award corrections leave it fixed", async () => {
  const g = await openRolloverGuild();

  try {
    await g.freeze(g.raid1);
    const m1Turn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm1'")[0]?.["turn"]);
    const m2Turn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm2'")[0]?.["turn"]);
    const m3Turn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm3'")[0]?.["turn"]);

    const ordered = ([
      { id: "m1" as const, turn: m1Turn },
      { id: "m2" as const, turn: m2Turn },
      { id: "m3" as const, turn: m3Turn },
    ]).toSorted((left, right) => left.turn - right.turn);

    const [excluded, winner, loser] = ordered;
    assert.ok(excluded && winner && loser);

    const crown = { slot: "Creature-corr:1", item: "Crown", itemId: 7201 };
    const nextTurn = g.fixture.maxTurn("prized") + 1;

    const wrap = raidEvent(g.raid1, 1);

    const events: RawEvent[] = [
      wrap(1, 100, roster(1, 100, [NAMES.m1, NAMES.m2, NAMES.m3])),
      wrap(2, 120, lootSeen(2, 120, "One", [crown])),
      wrap(3, 150, claims(3, 150, { ...crown, entries: [excluded, winner, loser].map(entry => ({ name: NAMES[entry.id], claim: "main" })) })),
      wrap(4, 155, claims(4, 155, { ...crown, revision: 2, entries: [{ name: NAMES[excluded.id], claim: "pass", reason: "already-owned" }] })),
      wrap(5, 156, award(5, 156, {
        ...crown, order: 1, winner: NAMES[winner.id], revision: g.fixture.revision(), ledger: "prized", selectedGroup: "recruit main", contested: true,
        claimants: [
          { name: NAMES[winner.id], claim: "main", group: "recruit main", included: true, credit_before: "0/1", turn_before: winner.turn, credit_after: "-1/2", turn_after: nextTurn },
          { name: NAMES[loser.id], claim: "main", group: "recruit main", included: true, credit_before: "0/1", turn_before: loser.turn, credit_after: "1/2", turn_after: loser.turn },
        ],
      })),
      wrap(6, 157, given(6, 157, NAMES[winner.id], crown)),
      wrap(7, 300, { kind: "raid_end", final_rseq: 7, handoffs: [], copies: [] }),
    ];

    assert.equal((await g.fixture.data.storeEvents(g.onyx, INSTALL_ONE, events, g.raid1.uploadIso)).rejected, 0);
    assert.equal((await g.fixture.settleAll(g.raid1.afterDeadlineIso)).outcome, "settled");

    const s1Closed = g.snapshotSeasonAccounts(1);
    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    assert.equal(s2.expected[0], loser.id);
    assert.ok(s2.expected.indexOf(excluded.id) < s2.expected.indexOf(winner.id));
    assert.equal(s2.expected.at(-1), winner.id);

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2, { deviceId: g.amber.id, installId: INSTALL_TWO });
    const positions = expectedPositions(s2.expected);
    await g.assertChainPositions(state2, positions, raid2.freezeIso, 0, "S2 after pre-delivery correction");

    const wrong = buildChainWalkEvents({
      raid: raid2, seasonId: s2.seasonId, installId: INSTALL_TWO,
      rosterNames: [NAMES[loser.id], NAMES[excluded.id]],
      winner: { memberId: loser.id, main: NAMES[loser.id] },
      delivered: true, deliveredTo: NAMES[excluded.id],
    });

    assert.equal((await g.fixture.data.storeEvents(g.amber, INSTALL_TWO, wrong.events, raid2.uploadIso)).rejected, 0);

    const incident = await g.records.record({ member_id: "officer" }, {
      kind: "correction", raidId: 1, itemName: "Crown", slotKey: crown.slot,
      fromMemberId: winner.id, toMemberId: excluded.id, summary: "Synthetic cross-season note",
      key: "corr-cross-season", now: raid2.uploadIso,
    });

    assert.equal(incident.outcome, "recorded");
    await g.actions.officer({ memberId: "gm", now: raid2.uploadIso, key: "start-xfer" }, "taldramir", { action: "transfer", copy: wrong.key, reason: "Synthetic wrong delivery" });
    const transferId = decodePositiveInt(g.fixture.rows("SELECT id FROM qm_chain_events WHERE kind = 'corrective_transfer' AND copy_key = ?", wrong.key)[0]?.["id"]);
    await g.actions.member({ memberId: excluded.id, now: raid2.uploadIso, key: "xfer-giver" }, "taldramir", { action: "confirm_transfer", record: transferId });
    await g.actions.member({ memberId: loser.id, now: raid2.uploadIso, key: "xfer-recv" }, "taldramir", { action: "confirm_transfer", record: transferId });

    assert.deepEqual(g.snapshotSeasonAccounts(1), s1Closed);
    assert.deepEqual(g.openingPrized(s2.seasonId), s2.expected);
    const raid3 = g.addRaid(3, 4);
    const state3 = await g.freeze(raid3);
    await g.assertChainPositions(state3, positions, raid3.freezeIso, 0, "S2 after post-award corrections");
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === loser.id)?.holder, true);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === excluded.id)?.holder, false);
  } finally {
    g.fixture.database.close();
  }
});

test("Raids frozen before rollover keep the prior season order while later raids use the new order", async () => {
  const g = await openRolloverGuild();

  try {
    const s1Expected = expectedPositions(g.openingPrized(1), ["m5"]);
    const state1Before = await g.freeze(g.raid1);
    await g.assertChainPositions(state1Before, s1Expected, g.raid1.freezeIso, 0, "S1 frozen pre-rollover");

    const s1First = g.openingPrized(1).find(id => ["m1", "m2", "m3", "m4"].includes(id));
    const s1Last = g.openingPrized(1).toReversed().find(id => ["m1", "m2", "m3", "m4"].includes(id));
    assert.ok(s1First && s1Last && s1First !== s1Last);
    g.setLedgerClosing(1, "prized", [
      { memberId: s1Last, num: 3n, den: 1n, turn: 901 },
      { memberId: s1First, num: -3n, den: 1n, turn: 999 },
    ]);

    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const s2Expected = expectedPositions(s2.expected);
    assert.notEqual(s2Expected.get(s1First), s1Expected.get(s1First));

    const snap1After = await run(g.fixture.d1, legendaryRaidSnapshot(1));
    assert.deepEqual(snap1After?.chains[0]?.candidates.map(row => [row.member_id, row.position]),
      state1Before.chains?.[0]?.candidates.map(row => [row.member_id, row.position]));

    const raid1LateSnap = g.addRaid(19, 0, "Amber", 1, -2);
    const lateSnap = await run(g.fixture.d1, raidSnapshot({ id: 19, startsAt: raid1LateSnap.startIso }, g.raid1.afterDeadlineIso));
    assert.ok(lateSnap?.legendary);
    assert.deepEqual(lateSnap.legendary.chains[0]?.candidates.map(row => [row.member_id, row.position]),
      state1Before.chains?.[0]?.candidates.map(row => [row.member_id, row.position]),
      "a delayed freeze of a Season 1 raid keeps Season 1 positions");

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2);
    await g.assertChainPositions(state2, s2Expected, raid2.freezeIso, 0, "S2 frozen post-rollover");
    g.markSettled(2, raid2.afterDeadlineIso);

    const raid3 = g.addRaid(3, 4);
    await g.freeze(raid3);
    const betweenFreezeAndStart = new Date(raid3.startMs - 20 * MINUTE_MS).toISOString();
    const attempt = await g.qm.startSeason({ member_id: "officer" }, { name: "Season 3", seed: "unused", now: betweenFreezeAndStart });

    if (attempt.outcome === "ok") {
      const raid3Season = Number(g.fixture.rows("SELECT season_id FROM raids WHERE id = 3")[0]?.["season_id"]);
      assert.equal(raid3Season, s2.seasonId, "an already-frozen raid keeps the season it froze in");
    } else {
      assert.equal(attempt.outcome, "waiting");
    }
  } finally {
    g.fixture.database.close();
  }
});

test("Delayed uploads from a closed season replay against their frozen snapshot after rollover", async () => {
  const g = await openRolloverGuild();

  try {
    const s1First = g.openingPrized(1).find(id => ["m1", "m2", "m3", "m4"].includes(id));
    const s1Last = g.openingPrized(1).toReversed().find(id => ["m1", "m2", "m3", "m4"].includes(id));
    assert.ok(s1First && s1Last);

    const nameOf = (id: string) => Match.value(id).pipe(
      Match.when("m1", () => NAMES.m1),
      Match.when("m2", () => NAMES.m2),
      Match.when("m3", () => NAMES.m3),
      Match.orElse(() => NAMES.m4),
    );

    await g.freeze(g.raid1);

    g.setLedgerClosing(1, "prized", [
      { memberId: s1Last, num: 3n, den: 1n, turn: 901 },
      { memberId: s1First, num: -3n, den: 1n, turn: 999 },
    ]);
    const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
    const s2Expected = expectedPositions(s2.expected);
    const s1Closed = g.snapshotSeasonAccounts(1);

    const raid2 = g.addRaid(2, 2);
    const state2 = await g.freeze(raid2, { deviceId: g.amber.id, installId: INSTALL_TWO });
    assert.ok(state2.unreported_raids?.includes(1));
    await g.assertChainPositions(state2, s2Expected, raid2.freezeIso, 0, "S2 while raid 1 unreported");

    const raid2Walk = buildChainWalkEvents({
      raid: raid2, seasonId: s2.seasonId, installId: INSTALL_TWO,
      rosterNames: [nameOf(s1Last), nameOf(s1First)],
      passes: [{ memberId: s1Last, main: nameOf(s1Last) }],
      winner: { memberId: s1First, main: nameOf(s1First) },
      delivered: true,
    });

    assert.equal((await g.fixture.data.storeEvents(g.amber, INSTALL_TWO, raid2Walk.events, raid2.uploadIso)).rejected, 0);

    const lateWalk = buildChainWalkEvents({
      raid: g.raid1, seasonId: 1, installId: INSTALL_ONE,
      rosterNames: [nameOf(s1First), nameOf(s1Last)],
      winner: { memberId: s1First, main: nameOf(s1First) },
      delivered: true,
    });

    const imported = await g.fixture.data.importLegendaryRaid({
      actorId: "gm", raidId: 1, installId: INSTALL_ONE, events: lateWalk.events, now: raid2.uploadIso,
    });

    assert.equal(imported.outcome, "imported");
    const decisions = await run(g.fixture.d1, legendaryCopyDecisions(1));
    assert.equal(decisions.get(lateWalk.key)?.winner, s1First);
    assert.equal(decisions.get(lateWalk.key)?.state, "delivered");
    assert.equal(g.fixture.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 1")[0]?.["state"], "reconciled");
    assert.equal(g.fixture.count("SELECT COUNT(*) AS n FROM qm_chain_incidents WHERE kind = 'duplicate_holder'"), 1);
    assert.deepEqual(g.snapshotSeasonAccounts(1), s1Closed);
    assert.deepEqual(g.openingPrized(s2.seasonId), s2.expected);

    const raid3 = g.addRaid(3, 4);
    const state3 = await g.freeze(raid3);
    assert.equal(state3.unreported_raids?.includes(1), false);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === s1First)?.holder, true);
    assert.equal(state3.chains?.[0]?.candidates.find(row => row.member_id === s1First)?.position, s2Expected.get(s1First));

    g.db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7401, 'Closed Band', 4, 'ordinary', 1)").run();
    const s2Before = g.snapshotSeasonAccounts(s2.seasonId);
    const bandSlot = "Creature-old-band:1";

    const wrap3 = (seq: number, offset: number, fields: RawEvent): RawEvent => ({
      ...fields, seq, rseq: seq - 100, at: raid3.startUnix + offset, raid_id: 3, package_id: `p3-${s2.seasonId}`, snapshot_id: "snapshot-3",
    });

    const m2Ord = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = ? AND ledger = 'ordinary' AND member_id = 'm2'", s2.seasonId)[0]?.["turn"]);

    await g.fixture.data.storeEvents(g.onyx, INSTALL_ONE, [
      wrap3(101, 100, { kind: "roster", members: [{ name: NAMES.m2, online: true }] }),
      wrap3(102, 120, { kind: "loot_seen", boss: "Old", items: [{ item_id: 7401, name: "Closed Band", quality: 4, slot_key: bandSlot }] }),
      wrap3(103, 150, { kind: "claims", slot_key: bandSlot, batch_id: "b-old", item_id: 7401, name: "Closed Band", opened_at: raid3.startUnix + 120, closed_at: raid3.startUnix + 150, closed_by: "timer", multi_slot: false, entries: [{ name: NAMES.m2, claim: "main", source: "addon", at: raid3.startUnix + 140, reason: "" }] }),
      wrap3(104, 151, { kind: "award", slot_key: bandSlot, item_id: 7401, name: "Closed Band", boss: "Old", order: 1, season_id: s2.seasonId, ledger_revision: g.fixture.revision(), winner: NAMES.m2, ledger: "ordinary", selected_group: "main", contested: false, passes: [], claimants: [{ name: NAMES.m2, claim: "main", group: "main", included: true, credit_before: "0/1", turn_before: m2Ord, credit_after: "0/1", turn_after: m2Ord }] }),
      wrap3(105, 152, { kind: "given", slot_key: bandSlot, item_id: 7401, name: "Closed Band", to: NAMES.m2, how: "master_loot" }),
      wrap3(106, 300, { kind: "raid_end", final_rseq: 6, handoffs: [], copies: [] }),
    ], raid3.uploadIso);

    await g.fixture.settlement.settle(3, raid3.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL });
    assert.equal(g.fixture.rows("SELECT state FROM addon_awards WHERE slot_key = ?", bandSlot)[0]?.["state"], "conflict");
    assert.deepEqual(g.snapshotSeasonAccounts(1), s1Closed);
    assert.deepEqual(g.snapshotSeasonAccounts(s2.seasonId), s2Before);
  } finally {
    g.fixture.database.close();
  }
});

const rolloverSeeds = [11, 29, 47, 83, 131, 197, 257, 389, 521, 733, 919, 1_201] as const;

test("Seeded multi-season rollovers match the independent oracle under roster churn", async () => {
  for (const seed of rolloverSeeds) {
    const rng = createRng(seed);
    const g = await openRolloverGuild();

    try {
      const pool = ["m1", "m2", "m3", "m4", "m5"];
      const departed = new Set<string>();
      const opted = new Set(["m1", "m2", "m3", "m4"]);
      let nextMember = 6;
      let nextRaid = 2;
      let day = 2;

      for (const id of pool) g.setCredited(id, rng(7));
      g.markSettled(1, g.raid1.afterDeadlineIso);
      let currentSeasonId = 1;
      let late: string[] = ["m5"];
      let currentOpening = g.openingPrized(1);

      for (let season = 2; season <= 4; season += 1) {
        const closing = g.closingPrized(currentSeasonId);
        const balances = new Map(closing.map(row => [row.memberId, { balance: row.balance, turn: row.turn }]));
        let turnCursor = Math.max(...closing.map(row => row.turn)) + 1;
        const active = pool.filter(id => !departed.has(id) && balances.has(id));

        for (let contest = 0; contest < 3 && active.length >= 2; contest += 1) {
          const count = 2 + rng(Math.min(3, active.length - 1));
          const picked = active.toSorted(() => rng(3) - 1).slice(0, count);
          const share = credit(1n, BigInt(picked.length));
          const winnerId = picked[rng(picked.length)];
          assert.ok(winnerId);

          for (const memberId of picked) {
            const row = balances.get(memberId);
            assert.ok(row);
            const delta = memberId === winnerId ? addCredit(share, credit(-1n, 1n)) : share;
            balances.set(memberId, { balance: addCredit(row.balance, delta), turn: memberId === winnerId ? turnCursor++ : row.turn });
          }
        }

        const updates = [...balances.entries()].flatMap(([memberId, row]) => currentOpening.includes(memberId) ? [{ memberId, num: row.balance[0], den: row.balance[1], turn: row.turn }] : []);
        g.setLedgerClosing(currentSeasonId, "prized", updates);

        g.setLedgerClosing(currentSeasonId, "ordinary", [{ memberId: "m1", num: BigInt(rng(20) - 10), den: 1n, turn: 800 + season }]);

        const eventAt = new Date(DAY_ZERO_MS + (day - 1) * DAY_MS).toISOString();

        if (departed.size === 0 && rng(2) === 0) {
          const target = pool[rng(pool.length)];
          assert.ok(target);
          g.setLeft(target, eventAt);
          departed.add(target);
        } else if (departed.size > 0 && rng(2) === 0) {
          const returning = [...departed][rng(departed.size)];
          assert.ok(returning);
          g.rejoin(returning, eventAt);
          departed.delete(returning);
        }

        const rollAt = new Date(DAY_ZERO_MS + day * DAY_MS - 4 * HOUR_MS).toISOString();
        const rolled = await g.rollover(`Season ${season}`, rollAt);
        currentSeasonId = rolled.seasonId;
        currentOpening = rolled.expected;
        late = [];

        const firstRaid = g.addRaid(nextRaid++, day);
        const firstState = await g.freeze(firstRaid);
        await g.assertChainPositions(firstState, expectedPositions(currentOpening, late), firstRaid.freezeIso, 0, `seed ${seed} S${season} raid 1`);
        g.markSettled(firstRaid.id, firstRaid.afterDeadlineIso);
        day += 2;

        if (rng(2) === 0) {
          const id = `m${nextMember++}`;
          const joinedAt = new Date(DAY_ZERO_MS + (day - 1) * DAY_MS).toISOString();
          const want = rng(2) === 0;
          g.addMember({ id, first: `Auto${id}`, last: "Raider", joinedAt, optIn: want });

          if (want) opted.add(id);
          pool.push(id);
          late.push(id);
        }

        const secondRaid = g.addRaid(nextRaid++, day);
        const secondState = await g.freeze(secondRaid);
        const expected = expectedPositions(currentOpening, late);
        await g.assertChainPositions(secondState, expected, secondRaid.freezeIso, 0, `seed ${seed} S${season} raid 2`);
        const activeMains = new Map(secondState.chains?.[0]?.candidates.flatMap(row => opted.has(row.member_id) ? [[row.main, "online" as const]] : []) ?? []);
        const predicted = expectedOffer(toOracleMembers(secondState), { roster: activeMains, lootable: new Set(), possession: new Set(), passes: new Set(), taken: new Set() });

        if (predicted !== undefined) {
          const direct = secondState.chains?.[0]?.candidates
            .filter(row => row.interested && row.eligible && !row.holder && !row.unresolved && activeMains.has(row.main))
            .toSorted((left, right) => Number(left.tier === "recruit") - Number(right.tier === "recruit") || left.position - right.position)[0];

          assert.equal(direct?.member_id, predicted.memberId, `seed ${seed} S${season} predicted winner`);
        }

        g.markSettled(secondRaid.id, secondRaid.afterDeadlineIso);
        day += 2;
      }
    } catch (error) {
      throw new Error(`Legendary rollover seed ${seed}`, { cause: error });
    } finally {
      g.fixture.database.close();
    }
  }
});

test("Lua saves reach the bot across seasonal rollover, reload and handoff through the Go uploader", {
  skip: process.env["QM_LEGENDARY_SERIALIZATION"] !== "1",
}, async t => {
  const workDir = mkdtempSync(join(tmpdir(), "legendary-rollover-pipe-"));

  try {
    const syncerBin = compileGoSyncer(workDir);

    await t.test("rollover, reload, handoff and second chain in both upload orders", async () => {
      for (const reverse of [false, true]) {
        const runDir = join(workDir, reverse ? "rev" : "fwd");
        mkdirSync(runDir, { recursive: true });
        const g = await openRolloverGuild();

        try {
          g.addSecondChain(["m1", "m2", "m3", "m4"]);
          g.setCredited("m1", 6);
          g.setCredited("m2", 6);
          g.setCredited("m3", 6);
          g.markSettled(1, g.raid1.afterDeadlineIso);
          g.setLedgerClosing(1, "prized", [
            { memberId: "m2", num: 1n, den: 3n, turn: 950 },
            { memberId: "m3", num: 23n, den: 70n, turn: 901 },
            { memberId: "m1", num: -1n, den: 3n, turn: 902 },
          ]);

          const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
          const s2Expected = expectedPositions(s2.expected);
          const raid2 = g.addRaid(2, 2);
          const stateA = await g.freeze(raid2, { deviceId: g.onyx.id, installId: INSTALL_ONE });
          const stateB = await g.freeze(raid2, { deviceId: g.amber.id, installId: INSTALL_TWO });
          await g.assertChainPositions(stateA, s2Expected, raid2.freezeIso, 0, "pipe S2 chain 1");
          await g.assertChainPositions(stateA, s2Expected, raid2.freezeIso, 1, "pipe S2 chain 2");

          const dataA = renderPackageWithGo(syncerBin, runDir, "a", stateA);
          const dataB = renderPackageWithGo(syncerBin, runDir, "b", stateB);
          const present = [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.officer, OFFICER_NAMES.standin];
          const specPath = join(runDir, "spec.lua");
          const cands = `{ ${present.map(luaQuote).join(", ")} }`;
          writeFileSync(specPath, buildLuaSpec({
            now: raid2.startUnix + 100,
            source: "Creature-pipe-2",
            roster: present.map(name => ({ name, online: true })),
            steps: [
              `{ kind = "open", drops = { { slot = 1, item_id = ${BOUGH}, name = ${luaQuote(BOUGH_NAME)}, quality = 4, candidates = ${cands} }, { slot = 2, item_id = ${SECOND_CHAIN_ITEM}, name = ${luaQuote(SECOND_CHAIN_NAME)}, quality = 4, candidates = ${cands} } } }`,
              `{ kind = "reload", writer = "a" }`,
              `{ kind = "reply", answer = "pass", expected_main = ${luaQuote(NAMES.m2)} }`,
              `{ kind = "reply", answer = "keep", expected_main = ${luaQuote(NAMES.m3)} }`,
              `{ kind = "handoff", to = "b" }`,
              `{ kind = "deliver_chain", copy_key = "2:Creature-pipe-2:${BOUGH}:1", to = ${luaQuote(NAMES.m3)} }`,
              `{ kind = "reload", writer = "b" }`,
              `{ kind = "open", drops = { { slot = 7, item_id = ${SECOND_CHAIN_ITEM}, name = ${luaQuote(SECOND_CHAIN_NAME)}, quality = 4, candidates = ${cands} } } }`,
              `{ kind = "reply", answer = "keep", expected_main = ${luaQuote(NAMES.m2)} }`,
              `{ kind = "deliver_chain", copy_key = "2:Creature-pipe-2:${SECOND_CHAIN_ITEM}:1", to = ${luaQuote(NAMES.m2)} }`,
              `{ kind = "end_raid" }`,
            ],
          }));

          execFileSync("lua", ["addon/test/legendary-rollover.lua", specPath, runDir, dataA, dataB], { stdio: "inherit" });
          const uploadA = exportSavedWithGo(syncerBin, runDir, join(runDir, "writer-a.lua"), "a", INSTALL_ONE);
          const uploadB = exportSavedWithGo(syncerBin, runDir, join(runDir, "writer-b.lua"), "b", INSTALL_TWO);

          const sequence = reverse ? [
            { device: g.amber, upload: uploadB },
            { device: g.onyx, upload: uploadA },
          ] : [
            { device: g.onyx, upload: uploadA },
            { device: g.amber, upload: uploadB },
          ];

          const accountsBefore = g.snapshotSeasonAccounts(s2.seasonId);

          for (const item of sequence) {
            const stored = await g.fixture.data.storeEvents(item.device, item.upload.installId, item.upload.events, raid2.uploadIso);
            assert.equal(stored.rejected, 0);
            assert.equal((await g.fixture.data.storeEvents(item.device, item.upload.installId, item.upload.events, raid2.uploadIso)).stored, 0);
          }

          await g.fixture.settlement.settle(2, raid2.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL });
          const decisions = await run(g.fixture.d1, legendaryCopyDecisions(2));
          assert.equal(decisions.get(`2:Creature-pipe-2:${BOUGH}:1`)?.winner, "m3");
          assert.equal(decisions.get(`2:Creature-pipe-2:${SECOND_CHAIN_ITEM}:1`)?.winner, "m2");
          assert.deepEqual(g.fixture.rows("SELECT state FROM qm_chain_reports WHERE raid_id = 2"), [{ state: "reconciled" }]);
          assert.deepEqual(g.fixture.rows("SELECT kind FROM qm_chain_incidents WHERE raid_id = 2 AND superseded_at IS NULL AND resolved_at IS NULL"), []);
          assert.deepEqual(g.snapshotSeasonAccounts(s2.seasonId), accountsBefore);
        } finally {
          g.fixture.database.close();
        }
      }
    });

    await t.test("Season 1 Lua fallback sets Season 2 priority after an officer maps the precursor to Season 2", async () => {
      const runDir = join(workDir, "fallback-pipe");
      mkdirSync(runDir, { recursive: true });
      const g = await openRolloverGuild({ optIns: ["m1"] });

      try {
        const m2Turn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm2'")[0]?.["turn"]);
        const m3Turn = Number(g.fixture.rows("SELECT turn FROM qm_accounts WHERE season_id = 1 AND ledger = 'prized' AND member_id = 'm3'")[0]?.["turn"]);
        const fbWinner = m2Turn < m3Turn ? "m2" : "m3";
        const fbLoser = fbWinner === "m2" ? "m3" : "m2";
        const present = [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.officer];
        const cands = `{ ${present.map(luaQuote).join(", ")} }`;

        const s1State = await g.freeze(g.raid1);
        const s1Data = renderPackageWithGo(syncerBin, runDir, "s1", s1State);
        const s1Spec = join(runDir, "s1.lua");
        writeFileSync(s1Spec, buildLuaSpec({
          now: g.raid1.startUnix + 100,
          source: "Creature-fb-pipe-1",
          roster: present.map(name => ({ name, online: true })),
          steps: [
            `{ kind = "open", drops = { { slot = 1, item_id = ${BOUGH}, name = ${luaQuote(BOUGH_NAME)}, quality = 4, candidates = ${cands} } } }`,
            `{ kind = "reply", answer = "pass", expected_main = ${luaQuote(NAMES.m1)} }`,
            `{ kind = "fallback_claim", copy_key = "1:Creature-fb-pipe-1:${BOUGH}:1", claims = { { name = ${luaQuote(NAMES.m2)}, choice = "main" }, { name = ${luaQuote(NAMES.m3)}, choice = "main" } }, expected_winner = ${luaQuote(NAMES[fbWinner])} }`,
            `{ kind = "deliver_chain", copy_key = "1:Creature-fb-pipe-1:${BOUGH}:1", to = ${luaQuote(NAMES[fbWinner])} }`,
            `{ kind = "end_raid" }`,
          ],
        }));
        execFileSync("lua", ["addon/test/legendary-rollover.lua", s1Spec, runDir, s1Data], { stdio: "inherit" });
        const s1Upload = exportSavedWithGo(syncerBin, runDir, join(runDir, "writer-a.lua"), "s1", INSTALL_ONE);
        assert.equal((await g.fixture.data.storeEvents(g.onyx, INSTALL_ONE, s1Upload.events, g.raid1.uploadIso)).rejected, 0);
        assert.equal((await g.fixture.settleAll(g.raid1.afterDeadlineIso)).outcome, "settled");
        assert.equal(g.fixture.rows("SELECT season_id FROM qm_items WHERE item_id = ?", BOUGH)[0]?.["season_id"], 1);

        g.db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm2', 'opt_in', 'member', 'm2', ?)").run(g.raid1.uploadIso);
        g.db.prepare("INSERT INTO qm_chain_events (chain_id, member_id, kind, source, by, at) VALUES (1, 'm3', 'opt_in', 'member', 'm3', ?)").run(g.raid1.uploadIso);
        const s2 = await g.rollover("Season 2", g.raid1.afterDeadlineIso);
        assert.equal(g.fixture.rows("SELECT season_id FROM qm_items WHERE item_id = ?", BOUGH)[0]?.["season_id"], 1);
        assert.equal(s2.expected[0], fbLoser);
        const mapped = await g.qm.mapItemSeason({ member_id: "officer" }, { refs: [{ itemId: BOUGH }], season: "Season 2", now: g.raid1.afterDeadlineIso });
        assert.equal(mapped.outcome, "ok");

        const raid2 = g.addRaid(2, 2);
        const s2State = await g.freeze(raid2, { deviceId: g.amber.id, installId: INSTALL_TWO });
        assert.ok(s2State.item_seasons.some(entry => "item_id" in entry && entry.item_id === BOUGH && entry.season_id === s2.seasonId));
        const s2Data = renderPackageWithGo(syncerBin, runDir, "s2", s2State);
        const s2Dir = join(runDir, "s2");
        mkdirSync(s2Dir, { recursive: true });
        const s2Spec = join(s2Dir, "s2.lua");

        const spec = buildLuaSpec({
          now: raid2.startUnix + 100,
          source: "Creature-fb-pipe-2",
          roster: [NAMES.m1, NAMES.m2, NAMES.m3, OFFICER_NAMES.standin].map(name => ({ name, online: true })),
          steps: [
            `{ kind = "open", drops = { { slot = 1, item_id = ${BOUGH}, name = ${luaQuote(BOUGH_NAME)}, quality = 4, candidates = { ${[NAMES.m1, NAMES.m2, NAMES.m3].map(luaQuote).join(", ")} } } } }`,
            `{ kind = "reply", answer = "keep", expected_main = ${luaQuote(NAMES[fbLoser])} }`,
            `{ kind = "deliver_chain", copy_key = "2:Creature-fb-pipe-2:${BOUGH}:1", to = ${luaQuote(NAMES[fbLoser])} }`,
            `{ kind = "end_raid" }`,
          ],
        });

        writeFileSync(s2Spec, spec.replace("return { ", `return { master_a = ${luaQuote(OFFICER_NAMES.standin)}, install_a = ${luaQuote(INSTALL_TWO)}, `));
        execFileSync("lua", ["addon/test/legendary-rollover.lua", s2Spec, s2Dir, s2Data], { stdio: "inherit" });
        const s2Upload = exportSavedWithGo(syncerBin, runDir, join(s2Dir, "writer-a.lua"), "s2", INSTALL_TWO);
        assert.equal((await g.fixture.data.storeEvents(g.amber, INSTALL_TWO, s2Upload.events, raid2.uploadIso)).rejected, 0);
        await g.fixture.settlement.settle(2, raid2.afterDeadlineIso, { officers: OFFICERS, raid: RAID_CHANNEL });
        assert.equal((await run(g.fixture.d1, legendaryCopyDecisions(2))).get(`2:Creature-fb-pipe-2:${BOUGH}:1`)?.winner, fbLoser);
        assert.equal(g.fixture.rows("SELECT season_id FROM qm_items WHERE item_id = ?", BOUGH)[0]?.["season_id"], s2.seasonId);
      } finally {
        g.fixture.database.close();
      }
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
