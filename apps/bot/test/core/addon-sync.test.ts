import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Option from "effect/Option";
import { MAX_CRAFT_JSON_BYTES } from "../../src/stores/craft-format.ts";
import { decodeCachedCraftState } from "../../src/stores/craft-store.ts";
import { attendanceFromSnapshots, indexCharacters } from "../../src/domain/addon-events.ts";
import { authenticateAddonUpdateKey, countAddonAddress, countAddonMember, normalizeLinkCode, parseSyncBody, syncAddonCrafts } from "../../src/domain/addon-sync.ts";
import { MAX_EVENTS } from "../../src/stores/addon-wire.ts";
import { creditedRaids } from "../../src/domain/quartermaster.ts";
import { run } from "../run-effect.ts";
import { type DatabaseHooks, interceptDatabase, ALT_OF_M1, award, claims, craftEvent, given, INSTALL_ONE, INSTALL_TWO, lootSeen, memberCraftOperation, NAMES, openFixture, RAID_END, RAID_START, roster, seedCraftBooks, UPLOAD } from "./addon-fixture.ts";
import type { D1PreparedStatement } from "@tiger/core/d1-types";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const miningRank = { op: "rank", profession: "mining", skill: 225, max_skill: 300 } as const;

const craftUploadSeconds = Date.parse(UPLOAD) / 1000;

const daySeconds = 86_400;

test("a link code works once, a fresh code expires after 10 minutes, and unlink cancels an unused code", async () => {
  const f = await openFixture();

  try {
    const issued = await f.data.issueLinkCode("officer", UPLOAD);

    if (issued.outcome !== "ok") throw new Error("No code");
    assert.equal((await f.data.redeemLinkCode(issued.code.toLowerCase().replace("-", " "), "PC", UPLOAD)).outcome, "ok", "the code is read in any case and spacing");
    assert.equal((await f.data.redeemLinkCode(issued.code, "PC", UPLOAD)).outcome, "bad_code", "a used code is refused");

    const fresh = await f.data.issueLinkCode("standin", UPLOAD);

    if (fresh.outcome !== "ok") throw new Error("No code");
    assert.equal((await f.data.redeemLinkCode(fresh.code, "PC", "2026-09-18T19:20:01.000Z")).outcome, "bad_code", "an unused code expires");

    const unused = await f.data.issueLinkCode("standin", UPLOAD);

    if (unused.outcome !== "ok") throw new Error("No code");
    await f.data.revokeDevices("standin", UPLOAD);
    assert.equal((await f.data.redeemLinkCode(unused.code, "PC", UPLOAD)).outcome, "bad_code", "unlink cancels the code that was not used yet");

    assert.equal((await f.data.redeemLinkCode("not a code", "PC", UPLOAD)).outcome, "bad_code");
    assert.equal(normalizeLinkCode("abcd-efgh"), "ABCDEFGH");
    assert.equal((await f.data.issueLinkCode("m1", UPLOAD)).outcome, "not_allowed", "a raider cannot link");
  } finally {
    f.database.close();
  }
});

test("concurrent chat link requests issue once and an old retry leaves the latest link active", async () => {
  const f = await openFixture();

  try {
    const first = () => f.data.issueLinkCode("officer", UPLOAD, "first");
    const calls = await Promise.all([first(), first()]);
    assert.deepEqual(calls.map(call => call.outcome).sort(), ["ok", "repeat"]);
    assert.deepEqual(await first(), { outcome: "repeat", sent: null });
    await f.data.recordLinkDelivery("officer", "first", true);
    await f.data.recordLinkDelivery("officer", "first", false);
    assert.equal((await f.data.issueLinkCode("officer", UPLOAD, "second")).outcome, "ok");
    f.database.prepare(`INSERT INTO addon_link_codes (code_hash, member_id, created_at, expires_at)
      VALUES ('expired', 'officer', '2000-01-01T00:00:00Z', '2000-01-01T00:10:00Z')`).run();
    assert.deepEqual(await first(), { outcome: "repeat", sent: true });
    assert.deepEqual(f.rows("SELECT call_key FROM addon_link_codes WHERE code_hash = 'expired'"), []);
    assert.deepEqual(f.rows("SELECT call_key FROM addon_link_codes WHERE member_id = 'officer' AND used_at IS NULL"), [{ call_key: "second" }]);
  } finally {
    f.database.close();
  }
});

test("the link route allows 10 tries per address in 10 minutes", async () => {
  const f = await openFixture();

  try {
    const tries = await Promise.all(Array.from({ length: 11 }, () => f.data.allowLinkAttempt("203.0.113.7", UPLOAD)));

    assert.equal(tries.length, 11);
    assert.equal(tries.filter(Boolean).length, 10);
    assert.equal(await f.data.allowLinkAttempt("203.0.113.8", UPLOAD), true, "another address has its own count");
    assert.equal(await f.data.allowLinkAttempt("203.0.113.7", "2026-09-18T19:20:00.000Z"), true, "the next window starts again");
  } finally {
    f.database.close();
  }
});

test("must fail: the confirm page shows a polled link request as confirmed, not as expired", async () => {
  const f = await openFixture();

  try {
    const started = await f.data.startLinkRequest("Officer PC", UPLOAD);

    assert.deepEqual(await f.data.linkRequest(started.requestId, "officer", UPLOAD), { installName: "Officer PC", state: "open" });
    assert.equal(await f.data.confirmLinkRequest(started.requestId, "officer", UPLOAD), "ok");
    assert.equal((await f.data.pollLinkRequest(started.requestId, started.pollSecret, UPLOAD)).status, "linked", "the uploader polls before the browser lands on the page");
    assert.deepEqual(await f.data.linkRequest(started.requestId, "officer", UPLOAD), { installName: "Officer PC", state: "confirmed" }, "the page after the redirect shows the link as done");
    assert.equal(await f.data.linkRequest("0000000000000000", "officer", UPLOAD), null, "an unknown request is still gone");
  } finally {
    f.database.close();
  }
});

test("Neon 10: the confirmed view is only for the officer who confirmed it, and only while the link is active", async () => {
  const f = await openFixture();

  try {
    const started = await f.data.startLinkRequest("Officer PC", UPLOAD);

    assert.equal(await f.data.confirmLinkRequest(started.requestId, "officer", UPLOAD), "ok");
    assert.deepEqual(await f.data.linkRequest(started.requestId, "standin", UPLOAD), { installName: "Officer PC", state: "expired" }, "another officer learns neither the name nor the status of a confirmed request");
    assert.deepEqual(await f.data.linkRequest(started.requestId, "officer", UPLOAD), { installName: "Officer PC", state: "confirmed" });
    assert.equal((await f.data.pollLinkRequest(started.requestId, started.pollSecret, UPLOAD)).status, "linked");
    assert.deepEqual(await f.data.linkRequest(started.requestId, "standin", UPLOAD), { installName: "Officer PC", state: "expired" }, "also after the poll");
    assert.deepEqual(await f.data.linkRequest(started.requestId, "officer", UPLOAD), { installName: "Officer PC", state: "confirmed" }, "the owner sees the link while it is active");
    assert.deepEqual(await f.data.linkRequest(started.requestId, "officer", "2026-09-18T19:30:00.000Z"), { installName: "Officer PC", state: "expired" }, "after the request ran out");
    await f.data.revokeDevices("officer", UPLOAD);
    assert.deepEqual(await f.data.linkRequest(started.requestId, "officer", UPLOAD), { installName: "Officer PC", state: "expired" }, "after the owner unlinked the PC");
    assert.equal((await f.data.linkRequest((await f.data.startLinkRequest("Third PC", UPLOAD)).requestId, "standin", UPLOAD))?.state, "open", "an open request shows to any officer, who may confirm it");
  } finally {
    f.database.close();
  }
});

test("must fail: unlink cancels the browser link requests of the member: a confirmed request that was not polled gives no token after it", async () => {
  const f = await openFixture();

  try {
    const started = await f.data.startLinkRequest("Officer PC", UPLOAD);

    assert.equal(await f.data.confirmLinkRequest(started.requestId, "officer", UPLOAD), "ok");
    await f.data.revokeDevices("officer", UPLOAD);
    assert.deepEqual(await f.data.pollLinkRequest(started.requestId, started.pollSecret, UPLOAD), { status: "expired" }, "the first poll after the unlink gets no token");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_devices WHERE revoked_at IS NULL"), 0, "no device was made after the unlink");
    assert.deepEqual(await f.data.linkRequest(started.requestId, "officer", UPLOAD), { installName: "Officer PC", state: "expired" }, "the page agrees with the uploader: the unlink came before the first poll, so no link was made");

    const other = await f.data.startLinkRequest("Stand-in PC", UPLOAD);

    assert.equal(await f.data.confirmLinkRequest(other.requestId, "standin", UPLOAD), "ok");
    await f.data.revokeDevices("officer", UPLOAD);
    assert.equal((await f.data.pollLinkRequest(other.requestId, other.pollSecret, UPLOAD)).status, "linked", "the unlink of one member leaves the requests of another member");
  } finally {
    f.database.close();
  }
});

test("must fail: tries that one address has used up do not use up the shared limit of the other addresses", async () => {
  const f = await openFixture();

  try {
    const routes = [
      ["link", 110, (address: string) => f.data.allowLinkAttempt(address, UPLOAD)],
      ["link start", 110, (address: string) => f.data.allowLinkStart(address, UPLOAD)],
      ["install start", 310, (address: string) => f.data.allowInstallStart(address, UPLOAD)],
    ] as const;

    for (const [route, tries, allow] of routes) {
      for (let index = 0; index < tries; index += 1) await allow("198.51.100.1");
      assert.equal(await allow("198.51.100.2"), true, `${route}: a refused try of one address does not count in the shared limit`);
    }
  } finally {
    f.database.close();
  }
});

test("a revoked or unknown token is refused, and a member who stopped being an officer is refused", async () => {
  const f = await openFixture();

  try {
    const issued = await f.data.issueLinkCode("standin", UPLOAD);

    if (issued.outcome !== "ok") throw new Error("No code");
    const linked = await f.data.redeemLinkCode(issued.code, "PC", UPLOAD);

    if (linked.outcome !== "ok") throw new Error("No token");
    assert.equal((await f.data.authenticate(linked.token)).outcome, "ok");
    assert.equal((await f.data.authenticate("0".repeat(64))).outcome, "unknown");
    f.database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'standin'").run();
    assert.equal((await f.data.authenticate(linked.token)).outcome, "not_allowed");
    f.database.prepare("UPDATE members SET rank = 'officer' WHERE id = 'standin'").run();
    assert.equal(await f.data.revokeDevices("standin", UPLOAD), 1);
    assert.equal((await f.data.authenticate(linked.token)).outcome, "unknown");
  } finally {
    f.database.close();
  }
});

test("a device revoked after its token check stores nothing", async () => {
  const f = await openFixture();

  try {
    const device = await f.device("standin");

    await f.data.revokeDevices("standin", UPLOAD);
    assert.deepEqual(await f.store(device, INSTALL_ONE, [roster(1, 600, EVERYONE)]), { stored: 0, rejected: 0, raids: [1] });
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements"), 0);
  } finally {
    f.database.close();
  }
});

test("must fail: an install belongs to the device that uploaded it first; another device that sends its install id stores nothing", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const standin = await f.device("standin");

    assert.equal((await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE)], UPLOAD)).stored, 1);
    const taken = await f.data.storeEvents(standin, INSTALL_ONE, [roster(2, 700, EVERYONE), award(3, 2400, { slot: "Creature-0-1:1", item: "Shield", itemId: 5001, order: 1, winner: null, revision: f.revision() })], UPLOAD);

    assert.equal(taken.stored, 0, "the second device cannot add events to the install of the first");
    assert.equal(taken.refused, "install_in_use");
    assert.deepEqual(f.rows("SELECT event_id, device_id FROM addon_events"), [{ event_id: `${INSTALL_ONE}:1`, device_id: officer.id }]);
    assert.equal((await f.data.storeEvents(officer, INSTALL_ONE, [roster(2, 700, EVERYONE)], UPLOAD)).stored, 1, "the first device goes on as before");
    assert.equal((await f.data.storeEvents(standin, INSTALL_TWO, [roster(1, 700, EVERYONE)], UPLOAD)).stored, 1, "the second device uses its own install");
  } finally {
    f.database.close();
  }
});

test("must fail: the state acks each install of the device on its own: two game accounts of one PC share one Data.lua", async () => {
  const f = await openFixture();

  try {
    const device = await f.device("officer");

    await f.data.storeEvents(device, INSTALL_ONE, [roster(1, 600, EVERYONE), roster(2, 900, EVERYONE), roster(3, 1200, EVERYONE)], UPLOAD);
    await f.data.storeEvents(device, INSTALL_TWO, [roster(1, 650, EVERYONE)], UPLOAD);
    const state = await f.data.state(device.id, UPLOAD);

    assert.deepEqual(state.acked, { [INSTALL_ONE]: 3, [INSTALL_TWO]: 1 }, "each install reads its own acked seq");
    assert.equal(Object.hasOwn(state, "acked_seq"), false, "one acked_seq for every account would drop the events of another account");
    assert.deepEqual((await f.data.state(null, UPLOAD)).acked, {}, "a state for no device acks nothing");
  } finally {
    f.database.close();
  }
});

test("the body check refuses 501 events and a bad install id", () => {
  assert.deepEqual(parseSyncBody({ install_id: INSTALL_ONE, events: Array.from({ length: MAX_EVENTS + 1 }, () => ({})) }), { ok: false, error: "too_many_events" });
  assert.deepEqual(parseSyncBody({ install_id: "short", events: [] }), { ok: false, error: "bad_request" });
});

test("an unreadable event is kept so the acked sequence moves, and the sequence stops at the first gap", async () => {
  const f = await openFixture();

  try {
    const device = await f.device("officer");

    assert.deepEqual(await f.data.storeEvents(device, INSTALL_ONE, [roster(1, 600, EVERYONE), { seq: 2, kind: "award", at: RAID_START + 700 }, { seq: 4, kind: "future_kind", at: RAID_START + 800 }, { kind: "roster" }], UPLOAD), { stored: 3, rejected: 1, raids: [1], generations: [{ raid_id: 1, upload_generation: 1 }] });
    assert.equal(await f.data.ackedSeq(INSTALL_ONE), 2);
    assert.deepEqual(f.rows("SELECT seq, valid FROM addon_events ORDER BY seq"), [{ seq: 1, valid: 1 }, { seq: 2, valid: 0 }, { seq: 4, valid: 0 }]);
    assert.equal((await f.data.storeEvents(device, INSTALL_ONE, [roster(1, 600, EVERYONE)], UPLOAD)).stored, 0, "a resend is ignored");
  } finally {
    f.database.close();
  }
});

test("the schema 2 state lists every raid-rank member in each ledger, the characters with role, spec and qualification, the night's awards and every unmatched name", async () => {
  const f = await openFixture();

  try {
    for (let day = 1; day <= 6; day += 1) {
      const id = 100 + day;

      f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Old', 10, 'done')").run(id, `2026-09-0${day}T17:00:00Z`, `2026-09-0${day}T19:00:00Z`);
      f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (?, 'm2', 2, 'present', 120, 'officer', ?)").run(id, UPLOAD);
    }

    f.database.prepare("UPDATE characters SET spec = '', role = 'tank' WHERE member_id = 'm3'").run();
    const device = await f.device("officer");
    const revision = f.revision();
    const top = f.maxTurn("ordinary");
    const claimants = [{ name: NAMES.m1, claim: "main", group: "A", included: true, reason: "first in line" }, { name: NAMES.m2, claim: "offspec", included: false }];

    await f.store(device, INSTALL_ONE, [
      roster(1, 600, [...EVERYONE, "Stranger One"]),
      roster(2, 900, [...EVERYONE, "Stranger Two"]),
      award(3, 2400, { slot: "S:1", item: "Shield", itemId: 5001, order: 1, winner: NAMES.m1, revision, claimants, passes: [NAMES.m3] }),
      given(4, 2410, NAMES.m1, { slot: "S:1", item: "Shield", itemId: 5001 }),
    ]);
    const state = await f.data.state(device.id, UPLOAD);

    assert.deepEqual(state.acked, { [INSTALL_ONE]: 0 }, "the fixture stores seq n as 10 n, so seq 1 is missing and nothing is acked");
    assert.deepEqual(state.season, { id: 1, ledger_revision: revision });

    for (const ledger of ["ordinary", "prized", "offspec"] as const) {
      assert.deepEqual(state.ledgers[ledger].at(-1), { name: NAMES.m5, credit: "0/1", turn: top + 1 }, `${ledger}: the new member is at the back with the turn the settlement gives`);
      assert.equal(new Set(state.ledgers[ledger].map(row => row.turn)).size, state.ledgers[ledger].length, "turns are unique");
    }

    assert.equal(state.schema, 2);
    assert.equal(Object.hasOwn(state, "plans"), false, "schema 2 has no gear plans");
    const character = (name: string) => state.characters.find(row => row.name === name);

    assert.deepEqual(character(NAMES.m1), { name: NAMES.m1, member: "m1", member_id: "m1", class: "WARRIOR", main: true, role: "dps", spec: "arms", qualified: false }, "melee is dps");
    assert.deepEqual(character(ALT_OF_M1), { name: ALT_OF_M1, member: "m1", member_id: "m1", class: "PRIEST", main: false, role: "healer", spec: "holy", qualified: false });
    assert.equal(character(NAMES.m2)?.qualified, true, "six credited raids before the start");
    assert.deepEqual([character(NAMES.m3)?.role, character(NAMES.m3)?.spec], ["tank", ""], "no recorded spec is an empty spec");
    assert.deepEqual(state.awards, [{ slot_key: "S:1", item_id: 5001, name: "Shield", boss: "One", order: 1, winner: NAMES.m1, ledger: "ordinary", state: "pending", given_to: NAMES.m1, claimants, passes: [NAMES.m3] }], "an award carries its claimants and passes as the addon sent them");
    assert.match(state.notes[0] ?? "", /2 names in the group have no character: Stranger One, Stranger Two/u);
  } finally {
    f.database.close();
  }
});

test("attendance counts only online slots in the scheduled window and keeps the observed minutes for qualification", async () => {
  const index = indexCharacters([{ id: 1, member_id: "m1", first_name: "Alder", last_name: "Stone", is_main: 1 }, { id: 2, member_id: "m2", first_name: "Birch", last_name: "Vale", is_main: 1 }]);
  const short = { start: RAID_START, end: RAID_START + 45 * 60 };
  const slots = (count: number, names: readonly string[]) => Array.from({ length: count }, (_, slot) => ({ at: RAID_START + slot * 300, names }));

  const plain = (drafts: ReturnType<typeof attendanceFromSnapshots>) => drafts.map(({ spans: _spans, ...draft }) => draft);

  assert.deepEqual(plain(attendanceFromSnapshots(slots(9, [NAMES.m1]), short, index)), [{ memberId: "m1", characterId: 1, status: "present", minutes: 45 }], "a 45 minute raid gives at most 45 minutes");
  assert.deepEqual(attendanceFromSnapshots(slots(9, [NAMES.m1]), short, index)[0]?.spans, [[RAID_START, RAID_START + 45 * 60]], "the spans are the wall-clock time of those minutes, merged");
  assert.deepEqual(plain(attendanceFromSnapshots([...slots(12, [NAMES.m2]), ...slots(30, [NAMES.m1])], { start: RAID_START, end: RAID_END + 3_600 }, index)), [
    { memberId: "m1", characterId: 1, status: "present", minutes: 120 },
    { memberId: "m2", characterId: 2, status: "left_early", minutes: 60 },
  ], "time after the first 120 minutes does not count");
  assert.deepEqual(attendanceFromSnapshots(slots(24, []), { start: RAID_START, end: RAID_END }, index), [], "nobody online, nobody counted");

  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-20T17:00:00Z', '2026-09-20T17:45:00Z', 'Short', 10, 'done')").run();
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (2, 'm1', 1, 'present', 45, 'officer', ?, 'addon')").run(UPLOAD);
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, 'm1', 1, 'left_early', 60, 'officer', ?, 'addon')").run(UPLOAD);
    assert.equal(await run(f.d1, creditedRaids("m1", "2026-09-30T00:00:00Z", { kind: "published" })), 1, "45 observed minutes give no credit; 60 do");
  } finally {
    f.database.close();
  }
});

test("must fail: a snapshot after the scheduled end adds no minutes, and each snapshot counts only the seconds it holds inside the window", () => {
  const index = indexCharacters([{ id: 1, member_id: "m1", first_name: "Alder", last_name: "Stone", is_main: 1 }]);
  const raid = { start: RAID_START, end: RAID_START + 62 * 60 };
  const seen = Array.from({ length: 11 }, (_, slot) => ({ at: RAID_START + slot * 300, names: [NAMES.m1] }));

  assert.equal(attendanceFromSnapshots([...seen, { at: raid.end + 60, names: [NAMES.m1] }], raid, index)[0]?.minutes, 55, "one minute after the end counts nothing");
  assert.equal(attendanceFromSnapshots([...seen, { at: raid.end - 30, names: [NAMES.m1] }], raid, index)[0]?.minutes, 55, "the last snapshot holds 30 seconds in the window, not a slot of 5 minutes");
  assert.equal(attendanceFromSnapshots([...seen, { at: raid.end - 90, names: [NAMES.m1] }], raid, index)[0]?.minutes, 56, "90 seconds are 1 whole minute");
});

test("must fail: online seconds count, not a whole 5 minute slot per online snapshot (decision A)", () => {
  const index = indexCharacters([{ id: 1, member_id: "m1", first_name: "Alder", last_name: "Stone", is_main: 1 }, { id: 2, member_id: "m2", first_name: "Birch", last_name: "Vale", is_main: 1 }]);
  const raid = { start: RAID_START, end: RAID_START + 120 * 60 };
  const at = (second: number, names: readonly string[]) => ({ at: RAID_START + second, names });
  const steps = [...Array.from({ length: 11 }, (_, slot) => at(slot * 300, [NAMES.m1])), at(3_300, [NAMES.m1]), at(3_599, [])];

  assert.equal(attendanceFromSnapshots(steps, raid, index)[0]?.minutes, 59, "3,599 seconds are 59 minutes");
  assert.equal(attendanceFromSnapshots([...steps.slice(0, -1), at(3_600, [])], raid, index)[0]?.minutes, 60, "3,600 seconds are 60 minutes");
  assert.equal(attendanceFromSnapshots([at(0, [NAMES.m1]), at(1_200, [])], raid, index)[0]?.minutes, 5);
  assert.equal(attendanceFromSnapshots([at(0, [NAMES.m1]), at(0, [NAMES.m2]), at(600, [])], raid, index, [{ memberId: "m1", fromMinute: 5, toMinute: 15 }])
    .map(({ memberId, minutes }) => `${memberId}:${minutes}`).join(" "), "m1:15 m2:5");
});

test("must fail: a raid that has not ended gives no credited raid", async () => {
  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-20T17:00:00Z', '2026-09-20T19:00:00Z', 'Long', 10, 'live')").run();
    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (2, 'm1', 1, 'present', 90, 'officer', '2026-09-20T18:40:00Z')").run();
    assert.equal(await run(f.d1, creditedRaids("m1", "2026-09-20T18:45:00Z", { kind: "published" })), 0, "the raid is still on");
    assert.equal(await run(f.d1, creditedRaids("m1", "2026-09-20T19:00:00.000Z", { kind: "published" })), 1, "the raid counts from its scheduled end");
  } finally {
    f.database.close();
  }
});

test("new members take turns in enrollment order, a turn is never used twice, and a member who joined after the raid start enters when the raid settles", async () => {
  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('m6', 'm6', 'raider', '[]', '2026-09-05T00:00:00Z'), ('m7', 'm7', 'raider', '[]', '2026-09-18T18:00:00Z')").run();
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (6, 'm6', 'Fir', 'Holt', 'mage', 'fire', 'ranged', 1), (7, 'm7', 'Gale', 'Ash', 'mage', 'fire', 'ranged', 1)").run();
    f.database.prepare("UPDATE qm_accounts SET turn = 50 WHERE ledger = 'ordinary' AND member_id = 'm4'").run();
    f.database.prepare("UPDATE members SET left_at = '2026-09-12T00:00:00Z' WHERE id = 'm4'").run();
    const top = { ordinary: 50, prized: f.maxTurn("prized"), offspec: f.maxTurn("offspec") };
    const state = await f.data.state(null, UPLOAD);

    for (const ledger of ["ordinary", "prized", "offspec"] as const) {
      assert.deepEqual(state.ledgers[ledger].slice(-2), [{ name: "Fir Holt", credit: "0/1", turn: top[ledger] + 1 }, { name: NAMES.m5, credit: "0/1", turn: top[ledger] + 2 }], `${ledger}: m6 joined first, so m6 gets the earlier turn`);
      assert.equal(state.next_turns[ledger], top[ledger] + 3, `${ledger}: the next turn counts the account of the member who left`);
    }

    assert.ok(!state.ledgers.ordinary.some(row => row.name === NAMES.m4), "the account of a member who left is not listed");
    assert.ok(!state.characters.some(row => row.name === "Gale Ash"), "a member who joined after the raid start has no record for this raid");
    assert.deepEqual(state.characters.find(row => row.name === NAMES.m1), { name: NAMES.m1, member: "m1", member_id: "m1", class: "WARRIOR", main: true, role: "dps", spec: "arms", qualified: false });

    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    const { winner, fields } = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
    const officer = await f.device("officer");

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { slot: "S:1", item: "Shield", itemId: 5001, order: 1, revision: f.revision(), ...fields }), given(3, 2410, NAMES[winner], { slot: "S:1", item: "Shield", itemId: 5001 })]);
    assert.equal((await f.settle()).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["S:1 delivered"]);
    const accounts = new Set(f.accounts());

    assert.ok(accounts.has(`ordinary m6 0/1 ${top.ordinary + 1}`) && accounts.has(`ordinary m5 0/1 ${top.ordinary + 2}`), [...accounts].join("\n"));
    assert.ok(accounts.has(`ordinary ${winner} -1/2 ${state.next_turns.ordinary}`), "the winner takes the next turn of the state");
    assert.ok(accounts.has(`ordinary m7 0/1 ${state.next_turns.ordinary + 1}`), "m7 joined during the raid: it enters the back after the booking, when the raid settles");
  } finally {
    f.database.close();
  }
});

test("migration 090 keeps a populated receipt table and accepts both evidence values", () => {
  const directory = fileURLToPath(new URL("../../../../packages/core/migrations/", import.meta.url));
  const files = readdirSync(directory).filter(file => file.endsWith(".sql")).sort();
  const database = new DatabaseSync(":memory:");

  try {
    database.exec("PRAGMA foreign_keys = ON");

    for (const file of files.filter(name => name < "090")) database.exec(readFileSync(join(directory, file), "utf8"));
    database.exec(`
      INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'gm', 'gm', '[]', '2026-01-01T00:00:00Z');
      INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'gm', 'Alder', 'Stone', 'warrior', 'arms', 'melee', 1);
      INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done');
      INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Test', 'open', 'fixed', 'gm', '2026-09-01T00:00:00Z');
      INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at) VALUES (1, 1, 1, 'One', 'Shield', 0, 'delivered', 'gm', '2026-09-18T18:00:00Z');
      INSERT INTO loot (id, raid_id, character_id, item_id, item_name, awarded_by, awarded_at) VALUES (1, 1, 1, 5001, 'Shield', 'gm', '2026-09-18T18:05:00Z');
      INSERT INTO qm_delivery_receipts (drop_id, proposal_revision, ledger_revision, loot_id, recorded_by, recorded_at, evidence) VALUES (1, 2, 7, 1, 'gm', '2026-09-18T18:05:00Z', 'operator_attested');
    `);
    database.exec(readFileSync(join(directory, "090_addon_sync.sql"), "utf8"));
    database.exec(`
      INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at) VALUES (2, 1, 1, 'One', 'Ring', 0, 'delivered', 'gm', '2026-09-18T18:10:00Z');
      INSERT INTO loot (id, raid_id, character_id, item_id, item_name, awarded_by, awarded_at) VALUES (2, 1, 1, 5002, 'Ring', 'gm', '2026-09-18T18:15:00Z');
      INSERT INTO qm_delivery_receipts (drop_id, proposal_revision, ledger_revision, loot_id, recorded_by, recorded_at, evidence) VALUES (2, 0, 8, 2, 'gm', '2026-09-18T18:15:00Z', 'addon_observed');
    `);

    assert.deepEqual(database.prepare("SELECT drop_id, proposal_revision, ledger_revision, loot_id, evidence FROM qm_delivery_receipts ORDER BY drop_id").all().map(row => ({ ...row })), [
      { drop_id: 1, proposal_revision: 2, ledger_revision: 7, loot_id: 1, evidence: "operator_attested" },
      { drop_id: 2, proposal_revision: 0, ledger_revision: 8, loot_id: 2, evidence: "addon_observed" },
    ]);
    assert.throws(() => database.exec("UPDATE qm_delivery_receipts SET evidence = 'guess' WHERE drop_id = 1"), /CHECK constraint failed/u);
  } finally {
    database.close();
  }
});

test("events from a second PC are stored for the same raid and the device's own officer records them", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const standin = await f.device("standin");

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE)], UPLOAD);
    await f.data.storeEvents(standin, INSTALL_TWO, [roster(1, 600, EVERYONE), roster(2, 9 * 3_600, EVERYONE)], UPLOAD);
    assert.deepEqual(f.rows("SELECT install_id, seq, raid_id FROM addon_events ORDER BY install_id, seq"), [
      { install_id: INSTALL_ONE, seq: 1, raid_id: 1 }, { install_id: INSTALL_TWO, seq: 1, raid_id: 1 }, { install_id: INSTALL_TWO, seq: 2, raid_id: null },
    ], "an event outside every raid window belongs to no raid");
  } finally {
    f.database.close();
  }
});

test("must fail: award, claims and given events after the award window belong to the raid of their slot, and an event with no known slot stays outside", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const belt = { slot: "C-2:1", item: "Belt", itemId: 7002 };
    const revision = f.revision();
    const OVERTIME = 7_200 + 70 * 60;

    const first = [roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring, belt]), claims(3, 2390, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }] }), claims(4, 2391, { ...belt, entries: [{ name: NAMES.m2, claim: "main" }] }),
      award(5, 2400, { ...ring, order: 1, revision, winner: NAMES.m1 }), award(6, 2401, { ...belt, order: 2, revision, winner: NAMES.m2 })];

    await f.data.storeEvents(officer, INSTALL_ONE, first, UPLOAD);

    const late = [given(7, OVERTIME, NAMES.m1, ring), claims(8, OVERTIME + 5, { ...belt, revision: 2, entries: [{ name: NAMES.m2, claim: "main" }] }), award(9, OVERTIME + 10, { ...belt, order: 2, revision, winner: NAMES.m2, corrected: 2 }),
      given(10, 7_200 + 9 * 3_600, NAMES.m3, { slot: "Unknown:1", item: "Cape", itemId: 9 }), roster(11, OVERTIME + 30, EVERYONE)];

    await f.data.storeEvents(officer, INSTALL_ONE, late, "2026-09-18T21:00:00.000Z");
    assert.deepEqual(f.rows("SELECT seq, kind, raid_id FROM addon_events WHERE seq >= 7 ORDER BY seq").map(row => `${String(row["seq"])} ${String(row["kind"])} ${String(row["raid_id"])}`),
      ["7 given 1", "8 claims 1", "9 award 1", "10 given null", "11 roster 1"], "the late events of a known slot belong to the raid; the roster is inside the 6 hour window");
  } finally {
    f.database.close();
  }
});

test("must fail: where two raid windows overlap, the delivery, the corrected award and the claims revision of a known slot stay with the raid of the slot", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const belt = { slot: "C-2:1", item: "Belt", itemId: 7002 };
    const revision = f.revision();

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T20:45:00Z', '2026-09-18T22:00:00Z', 'Synthetic test', 10, 'scheduled')").run();
    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring, belt]), claims(3, 2390, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }] }), claims(4, 2391, { ...belt, entries: [{ name: NAMES.m2, claim: "main" }] }),
      award(5, 2400, { ...ring, order: 1, revision, winner: NAMES.m1 }), award(6, 2401, { ...belt, order: 2, revision, winner: NAMES.m2 })], UPLOAD);

    const late = 4 * 3_600;

    await f.data.storeEvents(officer, INSTALL_ONE, [given(7, late, NAMES.m1, ring), claims(8, late + 5, { ...belt, revision: 2, entries: [{ name: NAMES.m2, claim: "main" }] }),
      award(9, late + 10, { ...belt, order: 2, revision, winner: NAMES.m2, corrected: 2 }), given(10, late + 20, NAMES.m3, { slot: "Unknown:1", item: "Cape", itemId: 9 }), roster(11, late + 30, EVERYONE)], "2026-09-18T21:05:00.000Z");
    assert.deepEqual(f.rows("SELECT seq, kind, raid_id FROM addon_events WHERE seq >= 7 ORDER BY seq").map(row => `${String(row["seq"])} ${String(row["kind"])} ${String(row["raid_id"])}`),
      ["7 given 1", "8 claims 1", "9 award 1", "10 given 2", "11 roster 2"], "an event with a known slot goes to its raid; an event with no known slot and a roster follow the time window (the latest start)");

    await f.data.storeEvents(officer, INSTALL_TWO, [given(1, late + 40, NAMES.m2, belt)], "2026-09-18T21:06:00.000Z");
    assert.deepEqual(f.rows("SELECT kind, raid_id FROM addon_events WHERE install_id = ?", INSTALL_TWO).map(row => `${String(row["kind"])} ${String(row["raid_id"])}`), ["given 1"]);
  } finally {
    f.database.close();
  }
});

test("rule 12: the state lists the season of each mapped item, so the addon can refuse an item of a closed season", async () => {
  const f = await openFixture();

  try {
    f.database.exec(`INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Older', 'closed', 'seed', 'gm', '2026-01-01T00:00:00Z');
      INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7101, 'Old Sword', 4, 'ordinary', 2), (7102, 'New Shield', 4, 'ordinary', 1), (7103, 'Unmapped Cape', 4, 'ordinary', NULL)`);
    const state = await f.data.state(null, UPLOAD);

    assert.deepEqual(state.item_seasons, [{ item_id: 7101, season_id: 2 }, { item_id: 7102, season_id: 1 }], "each mapped item, with its season id; an unmapped item is left out");
  } finally {
    f.database.close();
  }
});

test("must fail: the first upload that spans two raid windows keeps every event of a slot with the raid of its loot window", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T18:40:00Z', '2026-09-18T20:40:00Z', 'Synthetic test', 10, 'scheduled')").run();
    await f.data.storeEvents(officer, INSTALL_ONE, [lootSeen(1, 3_900, "One", [ring]), claims(2, 4_300, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }] }),
      award(3, 4_400, { ...ring, order: 1, revision: f.revision(), winner: NAMES.m1 }), given(4, 4_410, NAMES.m1, ring)], "2026-09-18T18:20:00.000Z");
    assert.deepEqual(f.rows("SELECT kind, raid_id FROM addon_events ORDER BY seq").map(row => `${String(row["kind"])} ${String(row["raid_id"])}`),
      ["loot_seen 1", "claims 1", "award 1", "given 1"], "one raid for the whole slot: the raid of its loot window");
  } finally {
    f.database.close();
  }
});

test("must fail: an upcoming optional run does not take the evidence of a scheduled raid that runs over", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };

    f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (2, '2026-09-18T19:45:00Z', '2026-09-18T21:45:00Z', 'Synthetic test', 10, 'scheduled', 1)").run();
    await f.data.storeEvents(officer, INSTALL_ONE, [lootSeen(1, 8_200, "One", [ring]), claims(2, 8_300, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }] }),
      award(3, 8_400, { ...ring, order: 1, revision: f.revision(), winner: NAMES.m1 }), given(4, 8_410, NAMES.m1, ring), roster(5, 8_420, EVERYONE)], "2026-09-18T19:25:00.000Z");
    assert.deepEqual(f.rows("SELECT kind, raid_id FROM addon_events ORDER BY seq").map(row => `${String(row["kind"])} ${String(row["raid_id"])}`),
      ["loot_seen 1", "claims 1", "award 1", "given 1", "roster 1"], "the scheduled raid keeps its evidence");
    assert.deepEqual(f.rows("SELECT raid_id FROM addon_raid_settlements"), [{ raid_id: 1 }], "the optional run collects nothing");
  } finally {
    f.database.close();
  }
});

test("must fail: an event after the window is not linked to a raid through the slot of a revoked device", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const standin = await f.device("standin");
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };

    await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: [{ name: NAMES.m1, claim: "main" }] }),
      award(4, 2400, { ...ring, order: 1, revision: f.revision(), winner: NAMES.m1 })], UPLOAD);
    assert.equal(await f.data.revokeDevices("officer", UPLOAD), 1);

    await f.data.storeEvents(standin, INSTALL_TWO, [given(1, 7_200 + 9 * 3_600, NAMES.m1, ring)], "2026-09-19T05:00:00.000Z");
    assert.deepEqual(f.rows("SELECT install_id, kind, raid_id FROM addon_events WHERE install_id = ?", INSTALL_TWO).map(row => `${String(row["kind"])} ${String(row["raid_id"])}`), ["given null"], "the slot of a revoked device links nothing");
  } finally {
    f.database.close();
  }
});

test("officer relay orders each scan by owner time and skips raid discovery for craft-only sync", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const first = await f.device("officer");
  const second = await f.device("standin");
  const newer = craftEvent(1, NAMES.m1, RAID_START + 100, { op: "book", profession: "tailoring", recipes: [{ recipe_name: "New Bag" }] });
  const older = craftEvent(1, NAMES.m1, RAID_START + 99, { op: "book", profession: "tailoring", recipes: [{ recipe_name: "Old Bag" }] });

  assert.equal((await f.data.state(first.id, UPLOAD)).schema, 2);
  assert.equal((await f.data.state(first.id, UPLOAD)).crafts, undefined);
  assert.deepEqual(await f.data.storeEvents(second, INSTALL_TWO, [newer], UPLOAD), { stored: 1, rejected: 0, raids: [] });
  assert.deepEqual(await f.data.storeEvents(first, INSTALL_ONE, [older], UPLOAD), { stored: 1, rejected: 0, raids: [] });
  assert.deepEqual(await f.data.storeEvents(first, INSTALL_ONE, [{ ...newer, seq: 2 }], UPLOAD), { stored: 1, rejected: 0, raids: [] });
  const state = await f.data.state(first.id, UPLOAD);

  assert.equal(state.schema, 2);
  assert.deepEqual(state.acked, { [INSTALL_ONE]: 2 });
  assert.deepEqual(state.crafts?.dictionary, [["New Bag", "", 0, 0, ""]]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE payload LIKE '%observation_conflict%'"), 0);
});

async function batchRace() {
  const race: DatabaseHooks = {};

  const f = await openFixture({ db: d1 => interceptDatabase(d1, {
    beforeBatch(queries) {
      const intercept = race.beforeBatch;

      delete race.beforeBatch;

      return intercept?.(queries);
    },
  }) });

  return { f, race };
}

test("a device revocation or lost install binding during upload writes neither receipt nor craft", async t => {
  const { f, race } = await batchRace();

  t.after(() => f.database.close());
  const first = await f.device("officer");
  const second = await f.device("standin");
  const scan = craftEvent(1, NAMES.m1, RAID_START, { op: "rank", profession: "mining", skill: 225, max_skill: 300 });

  race.beforeBatch = () => {
    f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, ?, ?)").run(INSTALL_ONE, second.id, UPLOAD);
  };

  assert.deepEqual(await f.data.storeEvents(first, INSTALL_ONE, [scan], UPLOAD), { stored: 0, rejected: 0, raids: [], refused: "install_in_use" });
  race.beforeBatch = () => {
    f.database.prepare("UPDATE addon_devices SET revoked_at = ? WHERE id = ?").run(UPLOAD, second.id);
  };

  assert.deepEqual(await f.data.storeEvents(second, INSTALL_TWO, [scan], UPLOAD), { stored: 0, rejected: 0, raids: [] });
  assert.equal(await f.data.ackedSeq(INSTALL_ONE), 0);
  assert.equal(await f.data.ackedSeq(INSTALL_TWO), 0);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_character_crafts"), 0);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
});

test("craft writes recheck the live character owner, archive and departure conditions", async t => {
  const { f, race } = await batchRace();

  t.after(() => f.database.close());
  const device = await f.device("officer");

  const changes = [
    ["UPDATE characters SET member_id = 'plain' WHERE id = 1", NAMES.m1],
    ["UPDATE characters SET archived_at = '2026-09-18' WHERE id = 2", NAMES.m2],
    ["UPDATE members SET left_at = '2026-09-18' WHERE id = 'm3'", NAMES.m3],
  ] as const;

  for (const [i, [sql, name]] of changes.entries()) {
    race.beforeBatch = () => f.database.exec(sql);
    const event = craftEvent(i + 1, name, RAID_START, { op: "rank", profession: "mining", skill: 225, max_skill: 300 });

    assert.deepEqual(await f.data.storeEvents(device, INSTALL_ONE, [event], UPLOAD), { stored: 1, rejected: 0, raids: [] });
  }

  assert.equal(await f.data.ackedSeq(INSTALL_ONE), 3);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE payload LIKE '%unresolved_character%'"), 3);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_character_crafts"), 0);
});

test("an over-budget state keeps whole recent books and marks omissions", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  seedCraftBooks(f, 45, 150, false);
  const device = await f.device("officer");
  const scan = craftEvent(1, "Craft0044 Crafter", RAID_START + 2000, { op: "rank", profession: "tailoring", skill: 299, max_skill: 300 });

  await f.data.storeEvents(device, INSTALL_ONE, [scan], UPLOAD);
  const state = (await f.data.state(device.id, UPLOAD)).crafts;

  assert.ok(state !== undefined);
  assert.equal(state.complete, false);
  assert.equal(state.rows.length, 45);
  const first = state.rows.find(row => row[0] === "Craft0000 Crafter");
  const lateRank = state.rows.find(row => row[0] === "Craft0044 Crafter");

  assert.equal(first?.[9].split(",").length, 150);
  assert.equal(lateRank?.[2], 299);
  assert.equal(lateRank?.[9], "-");
  const included = state.rows.flatMap(row => row[9] === "-" ? [] : [row[9].split(",")]);
  const referenced = new Set(included.flat());

  assert.ok(included.length > 1);
  assert.ok(included.every(refs => refs.length === 150));
  assert.equal(referenced.size, state.dictionary.length);
  assert.ok(Buffer.byteLength(JSON.stringify(state)) <= MAX_CRAFT_JSON_BYTES);
});

test("schema 2 state caps craft headers at 1024 and marks overflow", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  seedCraftBooks(f, 1025, 0, true);
  const device = await f.device("officer");
  const state = (await f.data.state(device.id, UPLOAD)).crafts;

  assert.equal(state?.complete, false);
  assert.equal(state?.rows.length, 1024);
  assert.equal(state?.rows[0]?.[0], "Craft0000 Crafter");
  assert.equal(state?.rows.at(-1)?.[0], "Craft1023 Crafter");
  assert.ok(state?.rows.every(row => row[9] === ""));
});

test("member writes retry roster changes without switching characters", async t => {
  const { f, race } = await batchRace();

  t.after(() => f.database.close());
  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);
  const add = f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'm1', ?, ?, 'mage', 'frost', 'ranged', 0)");
  assert.ok(key);
  const write = (name: string) => run(f.d1, syncAddonCrafts(undefined, key, { operations: [memberCraftOperation(name, RAID_START, miningRank)] }, UPLOAD));

  race.beforeBatch = () => {
    f.database.prepare("UPDATE characters SET member_id = 'plain', is_main = 0 WHERE id = 1").run();
  };

  assert.deepEqual((await write(NAMES.m1))?.results, [{ index: 0, status: "rejected", reason: "not_owned" }]);
  assert.deepEqual(f.rows("SELECT character_id FROM addon_character_crafts"), []);

  f.database.prepare("UPDATE characters SET member_id = 'm1' WHERE id = 1").run();
  race.beforeBatch = () => {
    f.database.prepare("UPDATE characters SET member_id = 'plain', archived_at = ? WHERE id = 1").run(UPLOAD);
    add.run(90, "Alder", "Grove");
  };

  assert.deepEqual((await write("Alder"))?.results, [{ index: 0, status: "rejected", reason: "unregistered" }]);
  assert.deepEqual(f.rows("SELECT character_id FROM addon_character_crafts"), []);

  race.beforeBatch = () => {
    add.run(91, "ALDER", "Stone");
  };

  assert.deepEqual((await write("Alder"))?.results, [{ index: 0, status: "rejected", reason: "unregistered" }]);
  assert.deepEqual((await write("alder GROVE"))?.results, [{ index: 0, status: "applied" }]);
  assert.deepEqual(f.rows("SELECT character_id FROM addon_character_crafts"), [{ character_id: 90 }]);

  let churn = 0;

  const changeRoster = () => {
    churn += 1;
    f.database.prepare("UPDATE characters SET last_name = ? WHERE id = 2").run("Vale " + churn);
    race.beforeBatch = changeRoster;
  };

  race.beforeBatch = changeRoster;
  await assert.rejects(write(ALT_OF_M1), /Craft roster changed/u);
  assert.equal(churn, 2);
  assert.deepEqual(f.rows("SELECT character_id FROM addon_character_crafts"), [{ character_id: 90 }]);

  race.beforeBatch = () => {
    f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  };

  assert.equal(await write(ALT_OF_M1), null);
  assert.deepEqual(f.rows("SELECT character_id FROM addon_character_crafts"), [{ character_id: 90 }]);
  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'm1'").run();

  race.beforeBatch = () => {
    f.database.prepare("DELETE FROM addon_update_keys").run();
  };

  assert.equal(await write(ALT_OF_M1), null);
  assert.deepEqual(f.rows("SELECT character_id FROM addon_character_crafts"), [{ character_id: 90 }]);
});

test("concurrent uses of the same update key advance its hourly touch once", async t => {
  let release = () => {};

  const bothRead = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  let pauseReads = false;

  function waitForBoth(statement: D1PreparedStatement): D1PreparedStatement {
    return {
      bind: (...values) => waitForBoth(statement.bind(...values)),
      run: () => statement.run(),
      all: <T extends object>() => statement.all<T>(),
      async first<T extends object>() {
        const row = await statement.first<T>();

        reads += 1;

        if (reads === 2) release();
        await bothRead;

        return row;
      },
    };
  }

  const f = await openFixture({ db: d1 => ({
    prepare(query) {
      const statement = d1.prepare(query);

      return pauseReads && query.includes("SELECT k.member_id, k.last_used_at") ? waitForBoth(statement) : statement;
    },
    batch: statements => d1.batch?.(statements) ?? Promise.resolve([]),
  }) });

  t.after(() => f.database.close());
  const install = await f.memberInstall("m1");
  f.database.exec(`
    CREATE TABLE key_touches (at TEXT);
    CREATE TRIGGER count_test_key_touch AFTER UPDATE OF last_used_at ON addon_update_keys
    BEGIN INSERT INTO key_touches VALUES (NEW.last_used_at); END;
  `);
  pauseReads = true;
  const first = "2026-09-18T20:10:00.000Z";
  const second = "2026-09-18T20:10:01.000Z";
  const uses = await Promise.all([f.authenticateUpdateKey(install.update_key, first), f.authenticateUpdateKey(install.update_key, second)]);

  assert.deepEqual(uses.map(key => key?.memberId), ["m1", "m1"]);
  const touches = f.rows("SELECT at FROM key_touches");

  assert.equal(touches.length, 1);
  assert.ok(touches[0]?.["at"] === first || touches[0]?.["at"] === second);
  pauseReads = false;
  await f.authenticateUpdateKey(install.update_key, "2026-09-18T20:50:00.000Z");
  await f.authenticateUpdateKey(install.update_key, "2026-09-18T21:10:01.000Z");
  assert.deepEqual(f.rows("SELECT at FROM key_touches"), [...touches, { at: "2026-09-18T21:10:01.000Z" }]);
});

test("the craft tag tracks visible headers, expiry, names and active membership", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const installer = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(installer.update_key, UPLOAD);

  assert.ok(key);

  const poll = (known_etag?: string, seconds = craftUploadSeconds) =>
    run(f.d1, syncAddonCrafts(undefined, key, { known_etag, operations: [] }, new Date(seconds * 1000).toISOString()));

  const initial = await poll("other-format");

  assert.ok(initial?.changed);
  assert.deepEqual(initial.crafts, { v: 1, complete: true, dictionary: [], rows: [] });
  assert.equal(initial.etag, "c1-" + createHash("sha256").update("[1,false,[]]").digest("hex"));
  assert.deepEqual(await poll(initial.etag), { changed: false, etag: initial.etag, results: [] });

  const oldest = craftUploadSeconds - 30 * daySeconds;
  const book = { op: "book", profession: "mining", recipes: [{ recipe_name: "Smelt Bar" }] } as const;

  const written = await run(f.d1, syncAddonCrafts(undefined, key, { operations: [
    memberCraftOperation(NAMES.m1, oldest, book),
    memberCraftOperation(NAMES.m1, oldest + 1, miningRank),
    memberCraftOperation(NAMES.m1, oldest, { op: "remove", profession: "tailoring" }),
  ] }, UPLOAD));

  assert.ok(written?.changed);
  assert.equal(written.crafts.dictionary.length, 1);
  const expiredBook = await poll(written.etag, craftUploadSeconds + 1);

  assert.ok(expiredBook?.changed);
  assert.deepEqual(expiredBook.crafts.dictionary, []);
  assert.deepEqual(expiredBook.crafts.rows.map(row => [row[1], row[4], row[8]]), [
    ["mining", oldest + 1, 0], ["tailoring", 0, oldest],
  ]);
  const expiredRank = await poll(expiredBook.etag, craftUploadSeconds + 2);

  assert.ok(expiredRank?.changed);
  assert.deepEqual(expiredRank.crafts.rows.map(row => row[1]), ["tailoring"]);
  const expiredRemoval = await poll(expiredRank.etag, craftUploadSeconds + daySeconds + 1);

  assert.ok(expiredRemoval?.changed);
  assert.equal(expiredRemoval.etag, initial.etag);

  const officer = await f.device("officer");

  await f.data.storeEvents(officer, INSTALL_ONE, [craftEvent(1, NAMES.m2, RAID_START, book)], UPLOAD);
  const shared = await poll(written.etag);

  assert.ok(shared?.changed);
  f.database.prepare("UPDATE characters SET last_name = 'Meadow' WHERE id = 2").run();
  const renamed = await poll(shared.etag);

  assert.ok(renamed?.changed);
  assert.ok(renamed.crafts.rows.some(row => row[0] === "Birch Meadow"));
  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 2").run(UPLOAD);
  const archived = await poll(renamed.etag);

  assert.ok(archived?.changed);
  assert.equal(archived.etag, written.etag);
  f.database.prepare("UPDATE characters SET archived_at = NULL WHERE id = 2").run();
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm2'").run(UPLOAD);
  const departed = await poll(renamed.etag);

  assert.ok(departed?.changed);
  assert.equal(departed.etag, archived.etag);
});

test("an idle tag hit over 25,000 recipes skips the recipe table", async t => {
  let recipeReads = 0;
  let failOnRecipeRead = false;

  const f = await openFixture({ db: d1 => interceptDatabase(d1, {
    onPrepare(query) {
      if (query.includes("addon_learned_recipes")) {
        recipeReads += 1;
        assert.equal(failOnRecipeRead, false, "an unchanged poll must not read recipes");
      }
    },
  }) });

  t.after(() => f.database.close());
  seedCraftBooks(f, 25, 1_000, false);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_learned_recipes"), 25_000);
  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);

  assert.ok(key);
  const first = await run(f.d1, syncAddonCrafts(undefined, key, { operations: [] }, UPLOAD));

  assert.ok(first?.changed);
  assert.equal(first.crafts.complete, false);
  assert.ok(recipeReads > 0, "the changed poll reads books");
  recipeReads = 0;
  failOnRecipeRead = true;
  assert.deepEqual(await run(f.d1, syncAddonCrafts(undefined, key, { operations: [], known_etag: first.etag }, UPLOAD)),
    { changed: false, etag: first.etag, results: [] });
  assert.equal(recipeReads, 0);
});

test("clients share one recipe join per craft revision and still need a live update key", async t => {
  let joins = 0;

  const f = await openFixture({ db: d1 => interceptDatabase(d1, {
    onPrepare(query) {
      if (query.includes("LEFT JOIN addon_learned_recipes")) joins++;
    },
  }) });

  t.after(() => f.database.close());
  const cached = new Map<string, Uint8Array<ArrayBuffer>>();

  const bucket = {
    async get(key: string) {
      const bytes = cached.get(key);

      return bytes === undefined ? null : { async arrayBuffer() { return bytes.buffer; } };
    },
    async put(key: string, bytes: Uint8Array) { cached.set(key, new Uint8Array(bytes)); },
  };

  const [one, two] = await Promise.all([f.memberInstall("m1"), f.memberInstall("m2")]);
  const firstKey = await f.authenticateUpdateKey(one.update_key, UPLOAD);
  const secondKey = await f.authenticateUpdateKey(two.update_key, UPLOAD);

  assert.ok(firstKey);
  assert.ok(secondKey);
  seedCraftBooks(f, 1, 2, false);
  const request = { operations: [] };
  const first = await run(f.d1, syncAddonCrafts(bucket, firstKey, request, UPLOAD));

  assert.ok(first?.changed);
  assert.equal(joins, 1);

  assert.deepEqual(await run(f.d1, syncAddonCrafts(bucket, secondKey, request, UPLOAD)), first);
  assert.equal(joins, 1);

  f.database.prepare("UPDATE characters SET last_name = 'Meadow' WHERE id = (SELECT character_id FROM addon_character_crafts LIMIT 1)").run();
  const next = await run(f.d1, syncAddonCrafts(bucket, secondKey, request, UPLOAD));

  assert.ok(next?.changed);
  assert.notEqual(next.etag, first.etag);
  assert.equal(joins, 2);
  assert.deepEqual(await run(f.d1, syncAddonCrafts(bucket, firstKey, request, UPLOAD)), next);
  assert.equal(joins, 2);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  assert.equal(await run(f.d1, syncAddonCrafts(bucket, firstKey, request, UPLOAD)), null);
  assert.equal(joins, 2);
});

test("corrupt cached craft snapshots rebuild from D1, repair the cache, and reuse the repaired entry", async t => {
  let joins = 0;

  const f = await openFixture({ db: d1 => interceptDatabase(d1, {
    onPrepare(query) {
      if (query.includes("LEFT JOIN addon_learned_recipes")) joins++;
    },
  }) });

  t.after(() => f.database.close());
  const cached = new Map<string, Uint8Array<ArrayBuffer>>();

  const bucket = {
    async get(key: string) {
      const bytes = cached.get(key);

      return bytes === undefined ? null : { async arrayBuffer() { return bytes.buffer; } };
    },
    async put(key: string, bytes: Uint8Array) { cached.set(key, new Uint8Array(bytes)); },
  };

  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);

  assert.ok(key);
  seedCraftBooks(f, 1, 2, false);
  const request = { operations: [] };
  const expected = await run(f.d1, syncAddonCrafts(bucket, key, request, UPLOAD));

  assert.ok(expected?.changed);
  assert.equal(joins, 1);
  assert.equal(cached.size, 1);

  const cacheKey = [...cached.keys()][0];

  assert.ok(cacheKey);
  const validText = new TextDecoder().decode(cached.get(cacheKey));
  const validState = Option.getOrThrow(decodeCachedCraftState(validText));

  const corruptPayloads = [
    "{not-json",
    JSON.stringify({ ...validState, v: 2 }),
    JSON.stringify({ ...validState, extra: true }),
    JSON.stringify({
      ...validState,
      rows: validState.rows.map((row, index) => index === 0 ? [...row.slice(0, 9), "z"] : row),
    }),
    JSON.stringify({
      ...validState,
      rows: validState.rows.map((row, index) => index === 0 ? [...row.slice(0, 6), 0, "", 0, ""] : row),
    }),
    JSON.stringify({
      ...validState,
      rows: validState.rows.map((row, index) => index === 0 ? [row[0], "unknown_prof", ...row.slice(2)] : row),
    }),
  ];

  let expectedJoins = joins;

  for (const payload of corruptPayloads) {
    cached.set(cacheKey, new TextEncoder().encode(payload));
    expectedJoins += 1;
    assert.deepEqual(await run(f.d1, syncAddonCrafts(bucket, key, request, UPLOAD)), expected);
    assert.equal(joins, expectedJoins);

    const repairedBytes = cached.get(cacheKey);

    assert.ok(repairedBytes);
    assert.ok(Option.isSome(decodeCachedCraftState(new TextDecoder().decode(repairedBytes))));

    assert.deepEqual(await run(f.d1, syncAddonCrafts(bucket, key, request, UPLOAD)), expected);
    assert.equal(joins, expectedJoins);
  }
});

test("decodeCachedCraftState accepts valid craft snapshot edge cases and rejects invalid references", () => {
  const edgeCases = [
    {
      v: 1,
      complete: false,
      dictionary: [["Smelt Copper", "Copper Bar", 2840, 2657, "Mining"]],
      rows: [
        ["Alice Vale", "mining", 150, 225, 1000, "a1b2c3d4", 1000, "e5f6a7b8", 0, "1"],
        ["Bob Reed", "alchemy", 0, 0, 0, "", 1000, "11223344", 0, ""],
        ["Cara Moss", "tailoring", 0, 0, 0, "", 0, "", 1000, "-"],
        ["Dan Oak", "enchanting", 300, 300, 1000, "99887766", 1000, "55443322", 0, "-"],
      ],
    },
    {
      v: 1,
      complete: true,
      dictionary: [],
      rows: [],
    },
  ];

  for (const state of edgeCases) {
    assert.ok(Option.isSome(decodeCachedCraftState(JSON.stringify(state))));
  }

  const invalidCases = [
    {
      v: 1,
      complete: true,
      dictionary: [["Smelt Copper", "", 0, 0, ""]],
      rows: [["Alice Vale", "mining", 250, 225, 1000, "a1b2c3d4", 1000, "e5f6a7b8", 0, "1"]],
    },
    {
      v: 1,
      complete: true,
      dictionary: [["Smelt Copper", "", 0, 0, ""]],
      rows: [["Alice Vale", "mining", 0, 0, 0, "", 1000, "e5f6a7b8", 0, "0"]],
    },
    {
      v: 1,
      complete: true,
      dictionary: [["Smelt Copper", "", 0, 0, ""]],
      rows: [["Alice Vale", "mining", 0, 0, 0, "", 1000, "e5f6a7b8", 0, "A"]],
    },
    {
      v: 1,
      complete: true,
      dictionary: [["Smelt Copper", "", 0, 0, ""]],
      rows: [["Alice Vale", "mining", 0, 0, 0, "", 0, "", 0, "1"]],
    },
  ];

  for (const state of invalidCases) {
    assert.ok(Option.isNone(decodeCachedCraftState(JSON.stringify(state))));
  }
});

test("a changed craft snapshot retries a concurrent replacement and checks the key again", async t => {
  let beforeBook: (() => void) | undefined;

  const f = await openFixture({ db: d1 => interceptDatabase(d1, {
    onPrepare(query) {
      if (query.includes("addon_learned_recipes")) {
        const hook = beforeBook;

        beforeBook = undefined;
        hook?.();
      }
    },
  }) });

  t.after(() => f.database.close());
  const install = await f.memberInstall("m1");
  const key = await f.authenticateUpdateKey(install.update_key, UPLOAD);
  const book = memberCraftOperation(NAMES.m1, RAID_START, { op: "book", profession: "mining", recipes: [{ recipe_name: "Original" }] });

  assert.ok(key);
  const written = await run(f.d1, syncAddonCrafts(undefined, key, { operations: [book] }, UPLOAD));

  assert.ok(written?.changed);
  beforeBook = () => {
    f.database.prepare("UPDATE addon_character_crafts SET recipes_hash = '12345678'").run();
    f.database.prepare("UPDATE addon_learned_recipes SET recipe_name = 'Replacement'").run();
  };

  const fresh = await run(f.d1, syncAddonCrafts(undefined, key, { operations: [] }, UPLOAD));

  assert.ok(fresh?.changed);
  assert.notEqual(fresh.etag, written.etag);
  assert.deepEqual(fresh.crafts.dictionary, [["Replacement", "", 0, 0, ""]]);
  assert.deepEqual(await run(f.d1, syncAddonCrafts(undefined, key, { operations: [book], known_etag: fresh.etag }, UPLOAD)),
    { changed: false, etag: fresh.etag, results: [{ index: 0, status: "rejected", reason: "observation_conflict" }] });

  let churn = 0;

  const changeBook = () => {
    churn += 1;
    f.database.prepare("UPDATE addon_character_crafts SET recipes_scanned_at = recipes_scanned_at + 1").run();
    beforeBook = changeBook;
  };

  beforeBook = changeBook;
  await assert.rejects(run(f.d1, syncAddonCrafts(undefined, key, { operations: [] }, UPLOAD)), /Craft headers changed/u);
  assert.equal(churn, 2);

  beforeBook = () => {
    f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  };

  assert.equal(await run(f.d1, syncAddonCrafts(undefined, key, { operations: [] }, UPLOAD)), null);
});

test("member addon rate counters enforce exact limits, bucket keys, and cross-service isolation", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const now = "2026-09-18T19:10:15.000Z";
  const nextWindow = "2026-09-18T19:20:00.000Z";
  const retrySeconds = 585;
  const window = Math.floor(Date.parse(now) / 600_000);
  const address = "203.0.113.42";
  const otherAddress = "203.0.113.43";
  const bucketHash = (label: string) => createHash("sha256").update(`${label}:${window}`).digest("hex");

  const services = [
    { name: "craft", addressPrefix: "addon-craft-ip", memberPrefix: "addon-craft-member", memberLimit: 30 },
    { name: "order", addressPrefix: "addon-order-ip", memberPrefix: "addon-order-member", memberLimit: 60 },
    { name: "talent", addressPrefix: "addon-talent-ip", memberPrefix: "addon-talent-member", memberLimit: 30 },
    { name: "diagnostic", addressPrefix: "addon-diagnostic-ip", memberPrefix: "addon-diagnostic-member", memberLimit: 5 },
    { name: "strategy", addressPrefix: "addon-strategy-ip", memberPrefix: "addon-strategy-member", memberLimit: 30 },
    { name: "ledger", addressPrefix: "addon-ledger-ip", memberPrefix: "addon-ledger-member", memberLimit: 30 },
    { name: "calendar", addressPrefix: "addon-calendar-ip", memberPrefix: "addon-calendar-member", memberLimit: 60 },
  ] as const;

  for (const service of services) {

    for (let i = 0; i < 120; i += 1) {
      assert.equal(await run(f.d1, countAddonAddress(service.name, address, now)), null, `${service.name} address try ${i + 1}`);
    }

    assert.equal(await run(f.d1, countAddonAddress(service.name, address, now)), retrySeconds, `${service.name} address limit`);
    assert.deepEqual(
      f.rows("SELECT requests, expires_at FROM addon_link_rates WHERE bucket_hash = ?", bucketHash(`${service.addressPrefix}:${address}`)),
      [{ requests: 120, expires_at: nextWindow }],
      `${service.name} address bucket`,
    );

    for (let i = 0; i < service.memberLimit; i += 1) {
      assert.equal(await run(f.d1, countAddonMember(service.name, "m1", now)), null, `${service.name} member try ${i + 1}`);
    }

    assert.equal(await run(f.d1, countAddonMember(service.name, "m1", now)), retrySeconds, `${service.name} member limit`);
    assert.deepEqual(
      f.rows("SELECT requests, expires_at FROM addon_link_rates WHERE bucket_hash = ?", bucketHash(`${service.memberPrefix}:m1`)),
      [{ requests: service.memberLimit, expires_at: nextWindow }],
      `${service.name} member bucket`,
    );

    assert.equal(await run(f.d1, countAddonAddress(service.name, otherAddress, now)), null, `${service.name} other address`);
    assert.equal(await run(f.d1, countAddonMember(service.name, "m2", now)), null, `${service.name} other member`);
    assert.equal(await run(f.d1, countAddonAddress(service.name, address, nextWindow)), null, `${service.name} next window address`);
    assert.equal(await run(f.d1, countAddonMember(service.name, "m1", nextWindow)), null, `${service.name} next window member`);
  }

  assert.deepEqual(f.rows("SELECT COUNT(*) AS n FROM addon_link_rates WHERE expires_at = ?", nextWindow), [{ n: 28 }]);

  const install = await f.memberInstall("m1");
  const authenticated = await run(f.d1, authenticateAddonUpdateKey(install.update_key, now));

  assert.deepEqual(authenticated, {
    memberId: "m1",
    keyHash: createHash("sha256").update(install.update_key).digest("hex"),
  });
  assert.equal(await run(f.d1, authenticateAddonUpdateKey("not-a-key", now)), null);
  assert.equal(await run(f.d1, authenticateAddonUpdateKey("0".repeat(64), now)), null);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(now);
  assert.equal(await run(f.d1, authenticateAddonUpdateKey(install.update_key, now)), null);
  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'm1'").run();
  await f.data.forgetUpdateKey(install.update_key);
  assert.equal(await run(f.d1, authenticateAddonUpdateKey(install.update_key, now)), null);
});
