import { countD1, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { awards } from "../../src/domain/addon-settlement.ts";
import { pendingSeasonAwards, startSeason } from "../../src/domain/quartermaster.ts";
import { readAddonState } from "../../src/domain/addon-sync.ts";
import { run as runEffect } from "../run-effect.ts";
import { ALT_OF_M1, award, claims, craftEvent, DEADLINE, given, interceptDatabase, handoff, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICER_NAMES, OFFICERS, openFixture, RAID_START, roster, SETTLE, UPLOAD, type ClaimsEntry, type Raider } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

async function shieldNight(plans: (f: Awaited<ReturnType<typeof openFixture>>) => void = () => undefined) {
  const f = await openFixture();

  f.claim("m1", "Shield", "main");
  f.claim("m2", "Shield", "main");
  plans(f);
  const night = await f.night();
  const shield = night.decide("ordinary", "main", ["m1", "m2"]);
  const winner = shield.winner;
  const loser: Raider = winner === "m1" ? "m2" : "m1";
  const officer = await f.device("officer");
  const events = [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(3, 2410, NAMES[winner], SHIELD)];

  return { f, night, shield, winner, loser, officer, events };
}

test("a sync stores evidence and books nothing; the settlement books the delivery once with addon evidence", async () => {
  const { f, winner, loser, officer, events } = await shieldNight();

  try {
    const before = f.accounts();
    const ordinaryTop = f.maxTurn("ordinary");

    await f.store(officer, INSTALL_ONE, events);
    assert.deepEqual(f.accounts(), before, "a sync never changes a ledger");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
    assert.equal((await f.settle(UPLOAD)).outcome, "not_due", "the raid waits for its award window and the quiet period");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);

    assert.equal((await f.settle()).outcome, "settled", "every award is final, so the raid closes before its deadline");
    const accounts = new Set(f.accounts());

    assert.ok(accounts.has(`ordinary ${winner} -1/2 ${ordinaryTop + 2}`), "winner balance and turn");
    assert.ok([...accounts].some(row => row.startsWith(`ordinary ${loser} 1/2 `)), "loser gains 1/2");
    assert.ok(accounts.has(`ordinary m5 0/1 ${ordinaryTop + 1}`), "the new member is enrolled at the back with the first booked award");
    assert.deepEqual(f.rows("SELECT evidence, recorded_by FROM qm_delivery_receipts"), [{ evidence: "addon_observed", recorded_by: "officer" }]);
    assert.deepEqual(f.rows("SELECT l.item_name, c.member_id FROM loot l JOIN characters c ON c.id = l.character_id"), [{ item_name: "Shield", member_id: winner }]);
    const log: unknown = JSON.parse(String(f.rows("SELECT claims FROM addon_awards")[0]?.["claims"]));

    assert.deepEqual(log, [NAMES.m1, NAMES.m2].map(name => ({ name, claim: "main", source: "addon", at: RAID_START + 2389, reason: "", excluded: null })), "the claim log is saved with the outcome");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);

    const booked = f.accounts();

    await f.store(officer, INSTALL_ONE, events, SETTLE);
    assert.equal((await f.settle("2026-09-18T21:05:00.000Z")).outcome, "busy");
    assert.deepEqual(f.accounts(), booked, "a resend and a second run book nothing more");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 1);
  } finally {
    f.database.close();
  }
});

test("must fail: a replay that picks another winner books nothing and opens no drop", async () => {
  const { f, loser, officer } = await shieldNight();

  try {
    const withoutNewMember = () => f.accounts().filter(account => !account.includes(" m5 "));
    const before = { accounts: withoutNewMember(), revision: f.revision() };

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, winner: NAMES[loser], revision: f.revision() }), given(3, 2410, NAMES[loser], SHIELD)]);
    await f.settle();
    await f.settle("2026-09-18T21:05:00.000Z");

    assert.deepEqual({ accounts: withoutNewMember(), revision: f.revision() }, { ...before, revision: before.revision + 3 }, "no booking: only the new member enters");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 conflict"]);
    const notes = f.rows("SELECT id, payload FROM jobs WHERE id LIKE 'addon-conflict:%'");

    assert.equal(notes.length, 1, "one officer note, even after a second run");
    assert.match(String(notes[0]?.["payload"]), new RegExp(OFFICERS, "u"));
    assert.match(String(notes[0]?.["payload"]), /replay of Shield picked/u);
  } finally {
    f.database.close();
  }
});

test("upload order does not change the result: the stand-in who took over delivers, and uploads before the officer", async () => {
  async function run(order: "award first" | "delivery first") {
    const { f, winner, shield, officer } = await shieldNight();
    const standin = await f.device("standin");
    const decision = [roster(1, 600, [...EVERYONE, OFFICER_NAMES.officer, OFFICER_NAMES.standin]), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields })];
    const delivery = [handoff(1, 2405, OFFICER_NAMES.standin, OFFICER_NAMES.officer), given(2, 2410, NAMES[winner], SHIELD)];

    if (order === "award first") {
      await f.store(officer, INSTALL_ONE, decision, UPLOAD);
      await f.store(standin, INSTALL_TWO, delivery, "2026-09-18T19:20:00.000Z");
    } else {
      await f.store(standin, INSTALL_TWO, delivery, UPLOAD);
      await f.store(officer, INSTALL_ONE, decision, "2026-09-18T19:20:00.000Z");
    }

    await f.settle();
    const result = { accounts: f.accounts(), states: f.awardStates() };

    f.database.close();

    return result;
  }

  const inOrder = await run("award first");

  assert.deepEqual(inOrder.states, ["Creature-0-1:1 delivered"]);
  assert.deepEqual(await run("delivery first"), inOrder);
});

test("awards settle in the saved order, whatever the event order, and a missing order holds the later awards", async () => {
  const f = await openFixture();

  try {
    for (const item of ["Ring", "Belt", "Boots"]) {
      f.claim("m1", item, "main");
      f.claim("m2", item, "main");
    }

    const night = await f.night();
    const officer = await f.device("officer");
    const standin = await f.device("standin");
    const base = f.revision();
    const slot = (item: string) => `Creature-0-2:${item}`;

    const decided = (seq: number, item: string, order: number) => {
      const { winner, fields } = night.decide("ordinary", "main", ["m1", "m2"]);

      return [award(seq, 2400 + order * 60, { slot: slot(item), item, itemId: 6000 + order, order, revision: base, ...fields }), given(seq + 1, 2410 + order * 60, NAMES[winner], { slot: slot(item), item, itemId: 6000 + order })];
    };

    const [ring, belt, boots] = [decided(3, "Ring", 1), decided(4, "Belt", 2), decided(7, "Boots", 3)];
    const group = [...EVERYONE, OFFICER_NAMES.officer, OFFICER_NAMES.standin];
    const window = (seq: number, offset: number, item: string, order: number) => lootSeen(seq, offset, item, [{ slot: slot(item), item, itemId: 6000 + order }]);

    await f.store(officer, INSTALL_ONE, [roster(1, 600, group), window(6, 2575, "Boots", 3), ...boots, handoff(5, 2570, OFFICER_NAMES.officer, OFFICER_NAMES.standin), window(2, 2400, "Ring", 1), ...ring]);
    assert.equal((await f.settle()).outcome, "waiting");
    assert.deepEqual(f.awardStates(), [`${slot("Ring")} delivered`], "Boots waits for the missing order 2");

    await f.store(standin, INSTALL_TWO, [roster(1, 610, group), handoff(2, 2500, OFFICER_NAMES.standin, OFFICER_NAMES.officer), window(3, 2505, "Belt", 2), ...belt], "2026-09-18T20:45:00.000Z");
    assert.equal((await f.settle("2026-09-18T21:10:00.000Z")).outcome, "settled", "the three awards are final and no order is missing");
    assert.deepEqual(f.awardStates(), [`${slot("Ring")} delivered`, `${slot("Belt")} delivered`, `${slot("Boots")} delivered`]);
    const chain = f.rows("SELECT revision_before, revision_after FROM addon_awards ORDER BY ord");

    for (const [index, link] of chain.entries()) {
      if (index > 0) assert.equal(link["revision_before"], chain[index - 1]?.["revision_after"], "each award starts from the revision the earlier award left");
    }

    assert.equal(chain.at(-1)?.["revision_after"], f.revision());
  } finally {
    f.database.close();
  }
});

test("exact credit and turns across prized, offspec, uncontested and unclaimed awards, with a new member", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Crown", "main");
    f.claim("m2", "Crown", "main");
    f.claim("m3", "Cloak", "offspec");
    f.claim("m4", "Cloak", "offspec");
    f.claim("m5", "Cloak", "offspec");
    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    const night = await f.night();
    const officer = await f.device("officer");
    const base = f.revision();
    const before = new Map(f.accounts().map(row => [row.split(" ").slice(0, 2).join(" "), row]));
    const top = { prized: f.maxTurn("prized"), offspec: f.maxTurn("offspec"), ordinary: f.maxTurn("ordinary") };
    const crownDecision = night.decide("prized", "recruit main", ["m1", "m2"]);
    const cloakDecision = night.decide("offspec", "offspec", ["m3", "m4", "m5"]);
    const shieldDecision = night.decide("ordinary", "main", ["m1"], { outside: [{ name: NAMES.m2, claim: "pass", group: "main", included: false, reason: "Passed." }] });
    const crown = crownDecision.winner;
    const cloak = cloakDecision.winner;

    const items = [
      { slot: "Creature-0-3:1", item: "Crown", itemId: 7001, order: 1, ...crownDecision.fields },
      { slot: "Creature-0-3:2", item: "Cloak", itemId: 7002, order: 2, ...cloakDecision.fields },
      { slot: "Creature-0-4:1", item: "Shield", itemId: 7003, order: 3, ...shieldDecision.fields, passes: [NAMES.m2], boss: "Two" },
      { slot: "Chest-0-5:1", item: "Rag", itemId: 7004, order: 4, winner: null, ledger: null, boss: "" },
    ];

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      ...items.flatMap((item, index) => [award(2 + index * 2, 2400 + index * 60, { ...item, revision: base }), ...(item.winner === null ? [] : [given(3 + index * 2, 2410 + index * 60, item.winner, item)])]),
    ]);
    assert.equal((await f.settle()).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-3:1 delivered", "Creature-0-3:2 delivered", "Creature-0-4:1 delivered", "Chest-0-5:1 unclaimed"]);

    const crownLoser: Raider = crown === "m1" ? "m2" : "m1";
    const cloakLoser: Raider = cloak === "m3" ? "m4" : "m3";
    const turnOf = (ledger: string, member: string) => Number(before.get(`${ledger} ${member}`)?.split(" ")[3]);
    const expected = new Map(before);

    expected.set(`prized ${crown}`, `prized ${crown} -1/2 ${top.prized + 2}`);
    expected.set(`prized ${crownLoser}`, `prized ${crownLoser} 1/2 ${turnOf("prized", crownLoser)}`);
    expected.set(`offspec ${cloak}`, `offspec ${cloak} -2/3 ${top.offspec + 2}`);
    expected.set(`offspec ${cloakLoser}`, `offspec ${cloakLoser} 1/3 ${turnOf("offspec", cloakLoser)}`);
    expected.set("offspec m5", `offspec m5 1/3 ${top.offspec + 1}`);
    expected.set("prized m5", `prized m5 0/1 ${top.prized + 1}`);
    expected.set("ordinary m5", `ordinary m5 0/1 ${top.ordinary + 1}`);
    assert.deepEqual(new Set(f.accounts()), new Set(expected.values()));

    assert.deepEqual(f.rows("SELECT item_name, state, winner_id FROM qm_drops ORDER BY id"), [
      { item_name: "Crown", state: "delivered", winner_id: crown }, { item_name: "Cloak", state: "delivered", winner_id: cloak },
      { item_name: "Shield", state: "delivered", winner_id: "m1" }, { item_name: "Rag", state: "unallocated", winner_id: null },
    ]);
    assert.deepEqual(f.rows("SELECT boss FROM raid_bosses ORDER BY position"), [{ boss: "One" }, { boss: "Two" }], "no boss row for a chest");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_delivery_receipts WHERE evidence = 'addon_observed'"), 3);
  } finally {
    f.database.close();
  }
});

test("two settlement runs at once book the ledger once", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events);
    const outcomes = (await Promise.all([f.settle(), f.settle(), f.settle()])).map(result => result.outcome).sort();

    assert.deepEqual(outcomes, ["busy", "busy", "settled"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 1);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 1);
  } finally {
    f.database.close();
  }
});

test("a run that stops after a commit leaves a state the next run continues from, with no stale conflict", async () => {
  let failAfterCommit = true;

  const f = await openFixture({
    db: d1 => interceptDatabase(d1, {
      onPrepare(query) {
        if (failAfterCommit && query.startsWith("SELECT 1 AS ok FROM addon_awards")) {
          failAfterCommit = false;
          throw new Error("The Worker stopped");
        }
      },
    }),
  });

  try {
    for (const item of ["Ring", "Belt"]) {
      f.claim("m1", item, "main");
      f.claim("m2", item, "main");
    }

    const night = await f.night();
    const officer = await f.device("officer");
    const ring = night.decide("ordinary", "main", ["m1", "m2"]);
    const belt = night.decide("ordinary", "main", ["m1", "m2"]);
    const base = f.revision();

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      award(2, 2400, { slot: "S:1", item: "Ring", itemId: 1, order: 1, revision: base, ...ring.fields }), given(3, 2410, NAMES[ring.winner], { slot: "S:1", item: "Ring", itemId: 1 }),
      award(4, 2500, { slot: "S:2", item: "Belt", itemId: 2, order: 2, revision: base, ...belt.fields }), given(5, 2510, NAMES[belt.winner], { slot: "S:2", item: "Belt", itemId: 2 }),
    ]);
    await assert.rejects(f.settle(), /The Worker stopped/u);
    assert.deepEqual(f.awardStates(), ["S:1 delivered"], "the first commit is whole");

    f.database.prepare("UPDATE addon_raid_settlements SET lease_token = 'crashed', lease_until = '2026-09-18T20:41:00.000Z'").run();
    assert.equal((await f.settle()).outcome, "busy");
    assert.equal((await f.settle("2026-09-18T20:42:00.000Z")).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["S:1 delivered", "S:2 delivered"], "the second award is booked, not marked stale");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 2);
  } finally {
    f.database.close();
  }
});

test("must fail: a ledger change between the settlement's read and its commit writes nothing", async () => {
  let interfere: (() => void) | null = null;

  const f = await openFixture({
    db: d1 => interceptDatabase(d1, {
      onPrepare(query) {
        if (query.startsWith("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM qm_drops")) interfere?.();
      },
    }),
  });

  try {
    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
    const officer = await f.device("officer");

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(3, 2410, NAMES[shield.winner], SHIELD)]);
    interfere = () => {
      interfere = null;
      f.database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '3' WHERE ledger = 'ordinary' AND member_id = 'm1'").run();
    };

    const ordinary = () => f.accounts().filter(row => row.startsWith("ordinary ") && !row.startsWith("ordinary m1 "));
    const before = ordinary();

    assert.equal((await f.settle()).outcome, "retry");
    assert.deepEqual(ordinary(), before, "the guarded batch wrote nothing");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id = 'm5'"), 0, "and enrolled nobody");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 0);
    assert.deepEqual(f.awardStates(), []);

    await f.settle("2026-09-18T20:45:00.000Z");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 conflict"], "the next run sees that a claimant changed and books nothing");
  } finally {
    f.database.close();
  }
});

test("must fail: an observation of another item, of an alt, or of another recipient never confirms the award", async () => {
  async function outcome(observation: ReturnType<typeof given>) {
    const { f, winner, shield, officer } = await shieldNight();

    try {
      await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), { ...observation, to: observation.to === "WINNER" ? NAMES[winner] : observation.to }]);
      const early = (await f.settle()).outcome;
      const late = (await f.settle(DEADLINE)).outcome;

      return { early, late, states: f.awardStates(), loot: f.count("SELECT COUNT(*) AS n FROM loot") };
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await outcome(given(3, 2410, "WINNER", { ...SHIELD, itemId: 9999 })), { early: "waiting", late: "settled", states: ["Creature-0-1:1 undelivered"], loot: 0 }, "another item id with the slot key");
  assert.deepEqual(await outcome(given(3, 2410, "WINNER", { slot: null, item: "Other Shield", itemId: null })), { early: "waiting", late: "settled", states: ["Creature-0-1:1 undelivered"], loot: 0 }, "another item name");
  assert.deepEqual(await outcome(given(3, 2410, ALT_OF_M1, SHIELD)), { early: "settled", late: "busy", states: ["Creature-0-1:1 conflict"], loot: 0 }, "an alt is another character");
  assert.deepEqual(await outcome(given(3, 2410, NAMES.m4, SHIELD)), { early: "settled", late: "busy", states: ["Creature-0-1:1 conflict"], loot: 0 }, "another recipient");
  assert.deepEqual(await outcome(given(3, 2390, "WINNER", SHIELD)), { early: "waiting", late: "settled", states: ["Creature-0-1:1 undelivered"], loot: 0 }, "a delivery seen before the award");
  assert.deepEqual(await outcome(given(3, 2410, "WINNER", { ...SHIELD, slot: "Creature-0-1:2" })), { early: "waiting", late: "settled", states: ["Creature-0-1:1 undelivered"], loot: 0 }, "a delivery of another copy");
});

test("rules 8 and 28: the earliest delivery decides; a later report of another recipient is an incident and the award stays booked", async () => {
  async function night(reports: readonly (readonly [offset: number, to: "WINNER" | "m4"])[], later: readonly (readonly [offset: number, to: "WINNER" | "m4"])[] = []) {
    const { f, winner, shield, officer } = await shieldNight();

    try {
      const report = (seq: number, [offset, to]: readonly [number, "WINNER" | "m4"]) => given(seq, offset, to === "WINNER" ? NAMES[winner] : NAMES.m4, SHIELD);
      const first = [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), ...reports.map((entry, index) => report(3 + index, entry))];

      await f.store(officer, INSTALL_ONE, first);
      await f.settle();

      if (later.length > 0) {
        await f.store(officer, INSTALL_ONE, later.map((entry, index) => report(10 + index, entry)), SETTLE);
        await f.settle("2026-09-18T21:05:00.000Z");
        await f.settle("2026-09-18T21:06:00.000Z");
      }

      return { states: f.awardStates(), loot: f.count("SELECT COUNT(*) AS n FROM loot"), incidents: f.rows("SELECT kind, slot_key, from_member_id, to_member_id FROM loot_incidents"), winner };
    } finally {
      f.database.close();
    }
  }

  const expected = (winner: string) => [{ kind: "wrong_delivery", slot_key: SHIELD.slot, from_member_id: winner, to_member_id: "m4" }];
  const same = await night([[2410, "WINNER"], [2420, "m4"]]);

  assert.deepEqual({ states: same.states, loot: same.loot, incidents: same.incidents }, { states: [`${SHIELD.slot} delivered`], loot: 1, incidents: expected(same.winner) }, "two reports in one upload");
  const afterwards = await night([[2410, "WINNER"]], [[2420, "m4"]]);

  assert.deepEqual({ states: afterwards.states, loot: afterwards.loot, incidents: afterwards.incidents }, { states: [`${SHIELD.slot} delivered`], loot: 1, incidents: expected(afterwards.winner) }, "a report in a later upload, and a repeated run, make one incident");
  const wrongFirst = await night([[2410, "m4"], [2420, "WINNER"]]);

  assert.deepEqual({ states: wrongFirst.states, loot: wrongFirst.loot, incidents: wrongFirst.incidents }, { states: [`${SHIELD.slot} conflict`], loot: 0, incidents: expected(wrongFirst.winner) }, "must fail: the wrong delivery came first, so nothing is booked");
});

test("rule 27: the ledgers use the downloaded roster for the whole raid, and a member who joined during the raid enters the back at settlement", async () => {
  const { f, winner, officer, events } = await shieldNight();

  try {
    const raid = f.rows("SELECT starts_at FROM raids WHERE id = 1")[0];
    const during = new Date(Date.parse(String(raid?.["starts_at"])) + 600_000).toISOString();

    f.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m6', 'Late One', 'raider', ?)").run(during);
    const ordinaryTop = f.maxTurn("ordinary");

    await f.store(officer, INSTALL_ONE, events);
    assert.equal((await f.settle()).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"], "the award books with the turns of the addon, with no conflict for a member who did not claim");
    assert.ok(new Set(f.accounts()).has(`ordinary ${winner} -1/2 ${ordinaryTop + 2}`), "the winner's turn does not count the late member");
    assert.deepEqual(f.rows("SELECT ledger, turn FROM qm_accounts WHERE member_id = 'm6' ORDER BY ledger"), [
      { ledger: "offspec", turn: f.maxTurn("offspec") }, { ledger: "ordinary", turn: ordinaryTop + 3 }, { ledger: "prized", turn: f.maxTurn("prized") },
    ], "the late member takes the next turn of each ledger when the raid settles");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE member_id = 'm6' AND credit_num = '0'"), 3, "with zero credit");
  } finally {
    f.database.close();
  }
});

async function settleLateClaim(joinedAt: string, entries: readonly ClaimsEntry[]) {
  const f = await openFixture();

  try {
    f.database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m6', 'Lateone Test', 'raider', ?)").run(joinedAt);
    f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (30, 'm6', 'Lateone', 'Test', 'mage', 'frost', 'ranged', 1)").run();
    const officer = await f.device("officer");
    const rule = await f.night();
    const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
    const decided = rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });
    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries }),
      award(4, 2400, { ...ring, order: 1, revision: f.revision(), ...decided.fields }),
      given(5, 2410, NAMES[decided.winner], ring),
    ]);
    await f.settle();

    return { states: f.awardStates(), note: String(f.rows("SELECT note FROM addon_awards WHERE slot_key = 'C-1:1'")[0]?.["note"] ?? "") };
  } finally {
    f.database.close();
  }
}

test("rule E: a claim of a member who joined after the download is a conflict for an officer, and a late member who did not claim causes none", async () => {
  const during = new Date((RAID_START + 600) * 1000).toISOString();
  const night = (lateClaims: boolean) => settleLateClaim(during, [NAMES.m1, NAMES.m2, ...(lateClaims ? ["Lateone Test"] : [])].map(name => ({ name, claim: "main" })));
  const claimed = await night(true);

  assert.deepEqual(claimed.states, ["C-1:1 conflict"], "the claim of the late member is not a guest claim: an officer fixes the award");
  assert.match(claimed.note, /Lateone Test joined after the Data\.lua download/u);
  assert.deepEqual((await night(false)).states, ["C-1:1 delivered"], "a late member who did not claim causes no conflict");
});

test("must fail: rule E: a member who joined after the download and before the snapshot is a guest click in the addon, and the bot keeps it a conflict, with no change of the winner", async () => {
  const night = (clicker: "member" | "stranger" | "none") => settleLateClaim("2026-09-18T10:00:00Z", [
    ...EVERYONE.slice(0, 2).map(name => ({ name, claim: "main" as const })),
    ...(clicker === "none" ? [] : [{ name: clicker === "member" ? "Lateone Test" : "Stranger Test", claim: "main" as const, guest: true }]),
  ]);

  const late = await night("member");

  assert.deepEqual(late.states, ["C-1:1 conflict"], "the guest click of a guild member is rule E: an officer fixes the award");
  assert.match(late.note, /Lateone Test joined after the Data\.lua download/u);
  assert.deepEqual((await night("stranger")).states, ["C-1:1 delivered"], "a click of a name that is not in the guild is a guest claim: excluded, no conflict");
  assert.deepEqual((await night("none")).states, ["C-1:1 delivered"], "no late click, no conflict");
});

test("rule 12: only the open season is live in a raid, so an item of a closed season is an officer conflict and the closed ledgers and their revision never change", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const night = await f.night();
    const base = f.revision();
    const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

    f.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, ledger_revision) VALUES (2, 'Old', 'closed', 'old', 'gm', '2026-01-01T00:00:00Z', 0)").run();

    for (const ledger of ["ordinary", "prized", "offspec"]) {
      for (const [index, member] of ["m1", "m2", "m3", "m4"].entries()) f.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, turn) VALUES (2, ?, ?, ?)").run(ledger, member, index + 1);
    }

    const closedBefore = () => JSON.stringify([f.rows("SELECT ledger, member_id, credit_num, credit_den, turn FROM qm_accounts WHERE season_id = 2 ORDER BY ledger, member_id"), f.rows("SELECT ledger_revision FROM qm_seasons WHERE id = 2")]);
    const closed = closedBefore();
    const sword = { slot: "C-1:1", item: "Old Sword", itemId: 7101 };
    const axe = { slot: "C-3:1", item: "Old Axe", itemId: 7103 };
    const shield = { slot: "C-2:1", item: "New Shield", itemId: 7102 };
    const open = night.decide("ordinary", "main", ["m3"]);

    f.database.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7101, 'Old Sword', 4, 'ordinary', 2), (7102, 'New Shield', 4, 'ordinary', 1), (7103, 'Old Axe', 4, 'ordinary', 2)").run();

    const old = { winner: NAMES.m1, ledger: "ordinary" as const, selectedGroup: "main", contested: true, claimants: [
      { name: NAMES.m1, claim: "main", group: "main", included: true, reason: "Wins.", credit_before: "0/1", turn_before: 1, credit_after: "-1/2", turn_after: 5 },
      { name: NAMES.m2, claim: "main", group: "main", included: true, reason: "Loses.", credit_before: "0/1", turn_before: 2, credit_after: "1/2", turn_after: 2 },
    ] };

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      lootSeen(2, 2300, "One", [sword]), claims(3, 2390, { ...sword, entries: need("m1", "m2") }),
      award(4, 2400, { ...sword, season: 2, order: 1, revision: base, ...old }), given(5, 2410, NAMES.m1, sword),
      lootSeen(6, 2500, "Two", [shield]), claims(7, 2590, { ...shield, entries: need("m3") }),
      award(8, 2600, { ...shield, boss: "Two", order: 2, revision: base, ...open.fields }), given(9, 2610, NAMES.m3, shield),
      lootSeen(10, 2700, "Three", [axe]), claims(11, 2790, { ...axe, entries: need("m4") }),
      award(12, 2800, { ...axe, boss: "Three", order: 3, revision: base, ...night.decide("ordinary", "main", ["m4"]).fields }), given(13, 2810, NAMES.m4, axe),
    ]);
    await f.settleAll(SETTLE);

    assert.deepEqual(f.awardStates(), ["C-1:1 conflict", "C-2:1 delivered", "C-3:1 conflict"]);
    assert.deepEqual(f.rows("SELECT season_id, slot_key FROM qm_drops ORDER BY id"), [{ season_id: 1, slot_key: "C-2:1" }], "only the open season's award has a drop");
    assert.equal(closedBefore(), closed, "rule 12: the closed ledgers and their revision are unchanged");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 2 AND member_id = 'm5'"), 0, "a closed season gets no new member");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_accounts WHERE season_id = 1 AND member_id = 'm1' AND credit_num <> '0'"), 0, "the open season's ledgers of m1 do not change");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 2, "each conflict is an incident for the officers");
  } finally {
    f.database.close();
  }
});

test("must fail: a delivery without a slot key confirms no award", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Shield", "main");
    const night = await f.night();
    const officer = await f.device("officer");
    const base = f.revision();
    const copy = night.decide("ordinary", "main", ["m1"]);

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      award(2, 2400, { slot: "S:1", item: "Shield", itemId: 5001, order: 1, revision: base, ...copy.fields }),
      award(3, 2401, { slot: "S:2", item: "Shield", itemId: 5001, order: 2, revision: base, ...copy.fields }),
      given(4, 2410, NAMES.m1, { slot: null, item: "Shield", itemId: 5001 }),
    ]);
    assert.equal((await f.settle()).outcome, "waiting");
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["S:1 undelivered", "S:2 undelivered"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
  } finally {
    f.database.close();
  }
});

test("must fail: a change of a claimant or a new season after the raid books nothing, with one note", async () => {
  for (const change of ["ledger change", "new season"] as const) {
    const { f, officer, events } = await shieldNight();

    try {
      await f.store(officer, INSTALL_ONE, events);

      if (change === "ledger change") {
        f.database.prepare("UPDATE qm_accounts SET credit_num = '1', credit_den = '3' WHERE ledger = 'ordinary' AND member_id = 'm1'").run();
      } else {
        f.database.prepare("UPDATE qm_seasons SET status = 'closed'").run();
        assert.equal((await runEffect(f.d1, startSeason({ member_id: "gm" }, { name: "Next", seed: "other", now: "2026-09-18T19:30:00Z" }))).outcome, "ok");
      }

      const withoutNewMember = () => f.accounts().filter(account => !account.includes(" m5 "));
      const before = withoutNewMember();

      await f.settle();
      assert.deepEqual(withoutNewMember(), before, change);
      assert.deepEqual(f.awardStates(), ["Creature-0-1:1 conflict"], change);
      const notes = f.rows("SELECT id, payload FROM jobs WHERE id LIKE 'addon-conflict:%'");

      assert.deepEqual(notes.map(note => note["id"]), [change === "new season" ? "addon-conflict:raid-1" : "addon-conflict:Creature-0-1:1"], change);
      assert.match(String(notes[0]?.["payload"]), change === "new season" ? /new loot season/u : /ledgers changed/u);
    } finally {
      f.database.close();
    }
  }
});

test("the replay claims only for members in the group at the award, and needs the ledger", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    f.claim("m3", "Shield", "pass");
    const night = await f.night();
    const officer = await f.device("officer");
    const base = f.revision();
    const before = f.accounts();

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), roster(2, 2000, [NAMES.m1, NAMES.m3, NAMES.m4]),
      award(3, 2400, { ...SHIELD, order: 1, revision: base, ...night.decide("ordinary", "main", ["m1"]).fields }), given(4, 2410, NAMES.m1, SHIELD),
      award(5, 2500, { slot: "S:2", item: "Shield", itemId: 5001, order: 2, winner: NAMES.m2, ledger: null, revision: base }), given(6, 2510, NAMES.m2, { slot: "S:2", item: "Shield", itemId: 5001 }),
    ]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered", "S:2 conflict"], "an award with a winner and no ledger is refused");
    const changed = f.accounts().filter(row => !before.includes(row));

    assert.ok(changed.every(row => row.includes(" m5 0/1 ")), "the uncontested award changes only the enrollment of the new member");
  } finally {
    f.database.close();
  }
});

test("must fail: a member that the game does not let receive the item cannot claim; an offline member in the group still claims", async () => {
  async function night(addon: "offline counts" | "offline left out") {
    const f = await openFixture();

    try {
      for (const member of ["m1", "m2", "m3"] as const) f.claim(member, "Shield", "main");
      const rule = await f.night();
      const officer = await f.device("officer");
      const notEligible = { name: NAMES.m3, claim: "main", group: "main", included: false, reason: "Not eligible for loot." };

      const decision = addon === "offline counts"
        ? rule.decide("ordinary", "main", ["m1", "m2"], { outside: [notEligible] })
        : rule.decide("ordinary", "main", ["m1"], { outside: [{ name: NAMES.m2, claim: "main", group: "main", included: false, reason: "Offline." }, notEligible] });

      await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE, [NAMES.m2]), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...decision.fields }), given(3, 2410, NAMES[decision.winner], SHIELD)]);
      await f.settle();

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night("offline counts"), ["Creature-0-1:1 delivered"], "m1 and the offline m2 contest the Shield");
  assert.deepEqual(await night("offline left out"), ["Creature-0-1:1 conflict"], "an addon that dropped the offline m2 does not match the rule");
});

test("an offline member in the group wins with the claim sent before the disconnect or set by the loot master, and the delivery waits for the reconnect", async () => {
  for (const source of ["addon", "lm_proxy"] as const) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const decision = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
      const winner = decision.winner;
      const entries = [{ name: NAMES.m1, claim: "main" as const }, { name: NAMES[winner === "m1" ? "m2" : "m1"], claim: "main" as const }].map(entry => (entry.name === NAMES[winner] ? { ...entry, source } : entry));

      await f.data.storeEvents(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE), lootSeen(2, 2340, "One", [SHIELD]), claims(3, 2390, { ...SHIELD, entries }),
        roster(4, 2395, EVERYONE, [NAMES[winner]]),
        award(5, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...decision.fields }),
      ], UPLOAD);
      assert.equal((await f.settle()).outcome, "waiting", `${source}: the award waits for the delivery`);
      assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards"), 0, `${source}: nothing is booked or given to another player`);

      await f.data.storeEvents(officer, INSTALL_ONE, [roster(6, 3000, EVERYONE), given(7, 3010, NAMES[winner], SHIELD)], "2026-09-18T20:45:00.000Z");
      await f.settle("2026-09-18T21:10:00.000Z");
      assert.deepEqual(f.awardStates(), [`${SHIELD.slot} delivered`], `${source}: the offline winner gets the item`);
      assert.deepEqual(f.rows("SELECT winner_member_id FROM addon_awards"), [{ winner_member_id: winner }]);
    } finally {
      f.database.close();
    }
  }
});

test("must fail: an award or a delivery from a PC that is not the raid's writer is never booked", async () => {
  const { f, winner, officer, events } = await shieldNight(fixture => fixture.claim("m3", "Cloak", "offspec"));

  try {
    const standin = await f.device("standin");
    const night = await f.night();
    const cloak = night.decide("offspec", "offspec", ["m3"]);

    await f.store(officer, INSTALL_ONE, events.slice(0, 2));
    await f.store(standin, INSTALL_TWO, [roster(1, 600, EVERYONE), given(2, 2410, NAMES[winner], SHIELD), award(3, 2500, { slot: "S:9", item: "Cloak", itemId: 9, order: 2, revision: f.revision(), ...cloak.fields }), given(4, 2510, NAMES.m3, { slot: "S:9", item: "Cloak", itemId: 9 })]);
    assert.equal((await f.settle()).outcome, "waiting");
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 undelivered", "S:9 conflict"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
    const notes = f.rows("SELECT slot_key, note FROM addon_awards ORDER BY ord").map(row => String(row["note"]));

    assert.match(notes[0] ?? "", /not the raid's loot writer also sent events/u);
    assert.match(notes[1] ?? "", /decided by a PC that was not the raid's loot writer/u);
  } finally {
    f.database.close();
  }
});

test("two PCs that name different winners make a conflict that the state shows", async () => {
  const { f, winner, loser, shield, officer } = await shieldNight();

  try {
    const standin = await f.device("standin");
    const base = f.revision();

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: base, ...shield.fields }), given(3, 2410, NAMES[winner], SHIELD)]);
    await f.store(standin, INSTALL_TWO, [roster(1, 600, [...EVERYONE, OFFICER_NAMES.standin]), handoff(2, 2402, OFFICER_NAMES.standin, OFFICER_NAMES.officer), award(3, 2405, { ...SHIELD, order: 1, winner: NAMES[loser], revision: base })]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 conflict"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
    const state = await f.data.state(null, "2026-09-18T21:00:00.000Z");

    assert.deepEqual(state.awards.map(entry => [entry.slot_key, entry.state]), [["Creature-0-1:1", "conflict"]]);
    assert.match(state.notes.join("\n"), /Two PCs chose differently/u);
  } finally {
    f.database.close();
  }
});

test("an award from a PC with older ledgers is refused alone; the awards from the current ledgers are booked", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Ring", "main");
    f.claim("m3", "Cloak", "offspec");
    const night = await f.night();
    const officer = await f.device("officer");
    const standin = await f.device("standin");
    const current = f.revision();

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { slot: "S:1", item: "Ring", itemId: 1, order: 1, revision: current - 1, ...night.decide("ordinary", "main", ["m1"]).fields }), given(3, 2410, NAMES.m1, { slot: "S:1", item: "Ring", itemId: 1 })]);
    await f.store(standin, INSTALL_TWO, [roster(1, 600, [...EVERYONE, OFFICER_NAMES.standin]), handoff(2, 2430, OFFICER_NAMES.standin, OFFICER_NAMES.officer), award(3, 2500, { slot: "S:2", item: "Cloak", itemId: 2, order: 2, revision: current, ...night.decide("offspec", "offspec", ["m3"]).fields }), given(4, 2510, NAMES.m3, { slot: "S:2", item: "Cloak", itemId: 2 })]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["S:1 conflict", "S:2 delivered"]);
    assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = 'S:1'")[0]?.["note"]), /other ledgers/u);
  } finally {
    f.database.close();
  }
});

test("must fail: the evidence of a device that was unlinked before the settlement is not used", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    await f.store(officer, INSTALL_ONE, events);
    await f.data.revokeDevices("officer", "2026-09-18T19:30:00.000Z");
    await f.settle();
    assert.deepEqual(f.awardStates(), []);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
    assert.deepEqual((await f.data.state(null, "2026-09-18T21:00:00.000Z")).awards, []);
  } finally {
    f.database.close();
  }
});

test("the same award and delivery from two PCs book once and are not a conflict", async () => {
  const { f, winner, officer, events } = await shieldNight();

  try {
    const standin = await f.device("standin");

    await f.store(officer, INSTALL_ONE, events);
    await f.store(standin, INSTALL_TWO, events.map(event => ({ ...event, at: event.at + 3 })));
    await f.settle();
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);
    assert.deepEqual(f.rows("SELECT winner_id FROM qm_drops"), [{ winner_id: winner }]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-conflict:%'"), 0);
  } finally {
    f.database.close();
  }
});

test("the loot summary is written once, with the awards of every PC", async () => {
  const { f, night, winner, officer, events } = await shieldNight(fixture => fixture.claim("m3", "Cloak", "offspec"));

  try {
    const standin = await f.device("standin");
    const base = f.revision();

    await f.store(officer, INSTALL_ONE, events);
    await f.store(standin, INSTALL_TWO, [roster(1, 3000, [...EVERYONE, OFFICER_NAMES.standin]), handoff(2, 3500, OFFICER_NAMES.standin, OFFICER_NAMES.officer), award(3, 3600, { slot: "S:9", item: "Cloak", itemId: 9, order: 2, revision: base, ...night.decide("offspec", "offspec", ["m3"]).fields }), given(4, 3610, NAMES.m3, { slot: "S:9", item: "Cloak", itemId: 9 })], "2026-09-18T19:20:00.000Z");
    assert.equal((await f.settle(UPLOAD)).outcome, "not_due", "the quiet time of the last upload has not passed");
    assert.equal((await f.settle()).outcome, "settled");
    assert.equal((await f.settle(DEADLINE)).outcome, "busy", "a settled raid takes no more runs");
    const summaries = f.rows("SELECT payload FROM jobs WHERE id = 'addon-loot-summary:1'");

    assert.equal(summaries.length, 1);
    assert.match(String(summaries[0]?.["payload"]), new RegExp(`Shield \\(One\\): ${NAMES[winner]}`, "u"));
    assert.match(String(summaries[0]?.["payload"]), new RegExp(`Cloak \\(One\\): ${NAMES.m3}`, "u"));
  } finally {
    f.database.close();
  }
});

test("a big raid settles in bounded runs that each stay far below the D1 limit of 1,000 queries", async () => {
  let counter: CountingD1 | undefined;

  const f = await openFixture({ db: d1 => {
    counter = countD1(d1);

    return counter;
  } });

  assert.ok(counter);

  try {
    const events: ReturnType<typeof award | typeof given | typeof roster>[] = [roster(1, 600, EVERYONE)];

    for (let index = 1; index <= 40; index += 1) {
      for (const member of ["m1", "m2", "m3", "m4"] as const) f.claim(member, `Item ${index}`, "main");
    }

    const night = await f.night();
    const officer = await f.device("officer");
    const base = f.revision();

    for (let index = 1; index <= 40; index += 1) {
      const { winner, fields } = night.decide("ordinary", "main", ["m1", "m2", "m3", "m4"]);

      events.push(award(index * 2, 2000 + index * 10, { slot: `S:${index}`, item: `Item ${index}`, itemId: 100 + index, order: index, revision: base, ...fields }), given(index * 2 + 1, 2005 + index * 10, NAMES[winner], { slot: `S:${index}`, item: `Item ${index}`, itemId: 100 + index }));
    }

    await f.store(officer, INSTALL_ONE, events);
    const runs: { readonly outcome: string; readonly queries: number }[] = [];

    for (;;) {
      counter.reset();
      const result = await f.settle();

      runs.push({ outcome: result.outcome, queries: counter.counts().statements });

      if (result.outcome !== "more") break;
    }

    assert.ok(runs.length > 1, "the work is split into runs");
    assert.ok(runs.every(run => run.queries < 600), JSON.stringify(runs));
    assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards WHERE state = 'delivered'"), 40, JSON.stringify(f.rows("SELECT slot_key, note FROM addon_awards WHERE state <> 'delivered'")));
  } finally {
    f.database.close();
  }
});

test("addon attendance counts online slots, stores the observed minutes and never overwrites an officer record", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const slots = Array.from({ length: 24 }, (_, slot) => roster(slot + 1, slot * 300, [NAMES.m1, NAMES.m2, NAMES.m3], slot >= 6 ? [NAMES.m3] : []));

    f.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (1, 'm2', 2, 'absent', NULL, 'officer', ?)").run(UPLOAD);
    await f.store(officer, INSTALL_ONE, slots);
    await f.settle();
    await f.settle("2026-09-18T21:05:00.000Z");

    assert.deepEqual(f.rows("SELECT member_id, status, minutes, source FROM attendance ORDER BY member_id"), [
      { member_id: "m1", status: "present", minutes: 120, source: "addon" },
      { member_id: "m2", status: "absent", minutes: null, source: "officer" },
      { member_id: "m3", status: "left_early", minutes: 30, source: "addon" },
    ], "an offline member gets no minutes, and the officer's record stays");
  } finally {
    f.database.close();
  }
});

test("a settled award keeps the claimants and passes that the addon sent, so a rebuild can show them", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Shield", "main");
    f.claim("m2", "Shield", "main");
    const night = await f.night();
    const officer = await f.device("officer");
    const { fields } = night.decide("ordinary", "main", ["m1"], { outside: [{ name: NAMES.m2, claim: "pass", group: "main", included: false, reason: "Passed." }] });

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...fields, passes: [NAMES.m2] }), given(3, 2410, NAMES.m1, SHIELD)]);
    await f.settle();
    const state = await f.data.state(null, "2026-09-18T21:00:00.000Z");

    assert.deepEqual(state.awards.map(entry => [entry.state, entry.claimants, entry.passes]), [["delivered", fields.claimants, [NAMES.m2]]]);
  } finally {
    f.database.close();
  }
});

async function ruleSixNight(f: Awaited<ReturnType<typeof openFixture>>) {
  const officer = await f.device("officer");
  const rule = await f.night();
  const base = f.revision();
  const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));
  const ring = { slot: "C-1:1", item: "Ring", itemId: 7001 };
  const belt = { slot: "C-2:1", item: "Belt", itemId: 7002 };

  return { officer, rule, base, need, ring, belt };
}

test("rule 6: a pending delivery holds only a later award on the same ledger with a claimant in common", async () => {
  async function night(laterClaimants: readonly Raider[], deliverRing: boolean, sameBoss = false) {
    const f = await openFixture();

    try {
      const { officer, rule, base, need, ring, belt } = await ruleSixNight(f);
      const first = rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });
      const later = rule.decide("ordinary", "main", [...laterClaimants], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        lootSeen(2, 2300, "One", sameBoss ? [ring, belt] : [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
        award(4, 2400, { ...ring, order: 1, revision: base, ...first.fields }),
        ...(deliverRing ? [given(5, 2410, NAMES[first.winner], ring)] : []),
        ...(sameBoss ? [] : [lootSeen(6, 2500, "Two", [belt])]), claims(7, sameBoss ? 2391 : 2590, { ...belt, entries: need(...laterClaimants) }),
        award(8, 2600, { ...belt, boss: sameBoss ? "One" : "Two", order: 2, revision: base, ...later.fields }),
        given(9, 2610, NAMES[later.winner], belt),
      ]);
      await f.settle();

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night(["m3"], false), ["C-2:1 delivered"], "the Belt has no claimant of the pending Ring: it is booked, and the Ring keeps waiting");
  assert.deepEqual(await night(["m2", "m3"], false), [], "must fail: the Belt shares m2 with the pending Ring on the same ledger, so it waits");
  assert.deepEqual(await night(["m3"], false, true), ["C-2:1 delivered"], "the Belt of the same boss has no claimant of the pending Ring: it is booked, and the Ring keeps waiting");
  assert.deepEqual(await night(["m2", "m3"], false, true), [], "must fail: the Belt of the same boss shares m2 with the pending Ring, so it waits");
});

test("must fail: rule 6 comes before the replay: a later award that shares a claimant with a pending item waits, also when the addon decided it after the delivery of that item", async () => {
  const f = await openFixture();

  try {
    const { officer, rule, base, need, ring, belt } = await ruleSixNight(f);
    const first = rule.decide("ordinary", "main", ["m1", "m2"]);
    const later = rule.decide("ordinary", "main", ["m1", "m2"]);

    assert.notEqual(first.winner, later.winner, "the Belt goes to the other claimant");

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring, belt]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }), claims(4, 2391, { ...belt, entries: need("m1", "m2") }),
      award(5, 2400, { ...ring, order: 1, revision: base, ...first.fields }), award(6, 2600, { ...belt, order: 2, revision: base, ...later.fields }), given(7, 2610, NAMES[later.winner], belt),
    ]);
    await f.settle();
    assert.deepEqual(f.awardStates(), [], "the Belt waits for the Ring: no conflict");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "no incident");

    await f.store(officer, INSTALL_ONE, [given(8, 2700, NAMES[first.winner], ring)]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["C-1:1 delivered", "C-2:1 delivered"], "the Ring books first, then the Belt in the saved order");
  } finally {
    f.database.close();
  }
});

test("rule 6: a delivery that comes in a later upload moves the turn of a later award with other claimants, in the saved order, with no conflict", async () => {
  const f = await openFixture();

  try {
    const { officer, rule, base, need, ring, belt } = await ruleSixNight(f);
    const ringDecision = rule.decide("ordinary", "main", ["m1", "m2"]);
    const beltDecision = rule.decide("ordinary", "main", ["m3", "m4"]);

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [ring, belt]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }), claims(4, 2391, { ...belt, entries: need("m3", "m4") }),
      award(5, 2400, { ...ring, order: 1, revision: base, ...ringDecision.fields }), award(6, 2600, { ...belt, order: 2, revision: base, ...beltDecision.fields }), given(7, 2610, NAMES[beltDecision.winner], belt),
    ]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["C-2:1 delivered"], "the Belt shares no claimant with the pending Ring: it books, with no conflict");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "no incident");

    await f.store(officer, INSTALL_ONE, [given(8, 2700, NAMES[ringDecision.winner], ring)]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["C-1:1 delivered", "C-2:1 delivered"], "the Ring books in the saved order and the Belt stays booked");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "still no incident");

    const turn = (member: Raider) => f.count(`SELECT turn AS n FROM qm_accounts WHERE ledger = 'ordinary' AND member_id = '${member}'`);

    const addonTurn = (decision: typeof ringDecision) => decision.fields.claimants?.find(claimant => claimant.name === NAMES[decision.winner])?.turn_after;

    assert.equal(turn(ringDecision.winner), addonTurn(ringDecision), "the Ring winner has the turn that the addon counted");
    assert.equal(turn(beltDecision.winner), turn(ringDecision.winner) + 1, "the Belt winner has the turn after the Ring winner");
    assert.equal(turn(beltDecision.winner), addonTurn(beltDecision), "and it is the turn that the addon counted");
  } finally {
    f.database.close();
  }
});

test("rule 6: each award that waits for its delivery has its own time limit, and a late delivery does not count", async () => {
  const WAIT = 6 * 3_600;
  const afterRingLimit = new Date((RAID_START + 2400 + WAIT + 600) * 1000).toISOString();

  async function night(ringDeliveredAt: number | null, now: string) {
    const f = await openFixture();

    try {
      const { officer, rule, base, need, ring, belt } = await ruleSixNight(f);
      const first = rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });
      const later = rule.decide("ordinary", "main", ["m2", "m3"], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
        award(4, 2400, { ...ring, order: 1, revision: base, ...first.fields }),
        ...(ringDeliveredAt === null ? [] : [given(5, ringDeliveredAt, NAMES[first.winner], ring)]),
        lootSeen(6, 2500, "Two", [belt]), claims(7, 2590, { ...belt, entries: need("m2", "m3") }),
        award(8, 2600, { ...belt, boss: "Two", order: 2, revision: base, ...later.fields }),
        given(9, 2610, NAMES[later.winner], belt),
      ]);
      const result = await f.settle(now);

      return { outcome: result.outcome, states: f.awardStates() };
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night(null, SETTLE), { outcome: "waiting", states: [] }, "inside its limit the Ring waits and holds the Belt, which shares a claimant");
  assert.deepEqual(await night(null, afterRingLimit), { outcome: "settled", states: ["C-1:1 undelivered", "C-2:1 delivered"] }, "after its own limit the Ring is undelivered and the Belt goes ahead, before the deadline of the raid, and every outcome is final");
  assert.deepEqual((await night(2400 + WAIT + 120, afterRingLimit)).states, ["C-1:1 undelivered", "C-2:1 delivered"], "must fail: a delivery that the game confirmed after the limit does not book the Ring");
});

test("rule 6: a seen item with no decision holds only the later awards that it can change", async () => {
  async function night(laterClaimants: readonly Raider[]) {
    const f = await openFixture();

    try {
      const { officer, rule, base, need, ring, belt } = await ruleSixNight(f);
      const later = rule.decide("ordinary", "main", [...laterClaimants], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        lootSeen(2, 2300, "One", [ring]), claims(3, 2390, { ...ring, entries: need("m1", "m2") }),
        lootSeen(6, 2500, "Two", [belt]), claims(7, 2590, { ...belt, entries: need(...laterClaimants) }),
        award(8, 2600, { ...belt, boss: "Two", order: 2, revision: base, ...later.fields }),
        given(9, 2610, NAMES[later.winner], belt),
      ]);
      await f.settle();

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night(["m3"]), ["C-2:1 delivered"], "the Belt has no claimant of the Ring: it is booked");
  assert.deepEqual(await night(["m2", "m3"]), [], "must fail: m2 can claim the Ring and the Belt on one ledger, so the Belt waits");
});

test("must fail: an item of the observed batch with no decision holds the batch, and at the deadline the officers get one note", async () => {
  const f = await openFixture();

  try {
    for (const item of ["Ring", "Belt", "Boots"]) f.claim("m1", item, "main");
    const night = await f.night();
    const officer = await f.device("officer");
    const base = f.revision();
    const item = (slot: string, name: string, itemId: number) => ({ slot, item: name, itemId });
    const [ring, belt, boots] = [item("C-1:1", "Ring", 1), item("C-1:2", "Belt", 2), item("C-2:1", "Boots", 3)];

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2390, "One", [ring, belt]),
      award(3, 2400, { ...ring, order: 1, revision: base, ...night.decide("ordinary", "main", ["m1"]).fields }), given(4, 2410, NAMES.m1, ring),
      lootSeen(5, 2590, "Two", [boots]), award(6, 2600, { ...boots, boss: "Two", order: 2, revision: base, ...night.decide("ordinary", "main", ["m1"]).fields }), given(7, 2610, NAMES.m1, boots),
    ]);
    assert.equal((await f.settle()).outcome, "waiting");
    assert.deepEqual(f.awardStates(), [], "the incomplete batch, and every award after it, waits");

    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["C-1:1 delivered", "C-2:1 delivered", "C-1:2 conflict"], "the later awards replay from the last confirmed state");
    const notes = f.rows("SELECT id, payload FROM jobs WHERE id LIKE 'addon-missing:%'");

    assert.equal(notes.length, 1);
    assert.match(String(notes[0]?.["payload"]), /saw Belt \(One\) drop, but no decision for it came/u);
    assert.match(String(f.rows("SELECT payload FROM jobs WHERE id = 'addon-loot-summary:1'")[0]?.["payload"]), /Ring \(One\)[^•]*• Boots \(Two\)[^•]*• Belt \(One\): an officer needs to check it/u, "the summary lists the missing item last");
    assert.equal((await f.settle(DEADLINE)).outcome, "busy");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-missing:%'"), 1, "one note");
  } finally {
    f.database.close();
  }
});

test("must fail: at the deadline a missing position of the saved order is a note for the officers, not a silent skip", async () => {
  const f = await openFixture();

  try {
    for (const item of ["Ring", "Boots"]) f.claim("m1", item, "main");
    const night = await f.night();
    const officer = await f.device("officer");
    const base = f.revision();

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      award(2, 2400, { slot: "S:1", item: "Ring", itemId: 1, order: 1, revision: base, ...night.decide("ordinary", "main", ["m1"]).fields }), given(3, 2410, NAMES.m1, { slot: "S:1", item: "Ring", itemId: 1 }),
      award(4, 2600, { slot: "S:3", item: "Boots", itemId: 3, order: 3, revision: base, ...night.decide("ordinary", "main", ["m1"]).fields }), given(5, 2610, NAMES.m1, { slot: "S:3", item: "Boots", itemId: 3 }),
    ]);
    assert.equal((await f.settle()).outcome, "waiting");
    assert.deepEqual(f.awardStates(), ["S:1 delivered"]);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["S:1 delivered", "S:3 delivered"]);
    assert.match(String(f.rows("SELECT payload FROM jobs WHERE id = 'addon-missing:raid-1'")[0]?.["payload"]), /no decision came for position 2 of the saved order/u);
  } finally {
    f.database.close();
  }
});

test("must fail: a prized item after an ordinary item of the same loot window is not booked", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Ring", "main");
    f.claim("m2", "Crown", "main");
    const night = await f.night();
    const officer = await f.device("officer");
    const base = f.revision();
    const ring = { slot: "C-1:1", item: "Ring", itemId: 1 };
    const crown = { slot: "C-1:2", item: "Crown", itemId: 2 };

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2390, "One", [ring, crown]),
      award(3, 2400, { ...ring, order: 1, revision: base, ...night.decide("ordinary", "main", ["m1"]).fields }), given(4, 2410, NAMES.m1, ring),
      award(5, 2401, { ...crown, order: 2, revision: base, ...night.decide("prized", "recruit main", ["m2"]).fields }), given(6, 2420, NAMES.m2, crown),
    ]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["C-1:1 conflict", "C-1:2 conflict"]);
    assert.match(String(f.rows("SELECT note FROM addon_awards WHERE slot_key = 'C-1:1'")[0]?.["note"]), /prized items come before ordinary items/u);
  } finally {
    f.database.close();
  }
});

test("rules 22 and 30: an optional run gets no package and its upload is ignored, with no booking, incident or note", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    f.database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
    f.database.prepare("DELETE FROM raid_loot_snapshots").run();
    const before = f.accounts();
    const state = await runEffect(f.d1, readAddonState(null, "2026-09-18T20:00:00.000Z"));

    assert.equal(state.raid, null, "the addon state names no raid for an optional run, so the addon has no policy package");
    await f.store(officer, INSTALL_ONE, events);
    assert.equal((await f.settle()).outcome, "settled");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots"), 0, "the settlement makes no snapshot for an optional run");
    assert.equal(await runEffect(f.d1, pendingSeasonAwards("2026-09-18T20:00:00.000Z")), 0, "an optional upload does not hold a season change");
    assert.deepEqual(f.accounts(), before, "no credit changes");
    assert.deepEqual(f.awardStates(), [], "no award row");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "no incident");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs"), 0, "no note");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM attendance"), 0, "no attendance");
    assert.deepEqual(await runEffect(f.d1, awards(1, "2026-09-18T20:00:00.000Z")), []);
    assert.equal((await f.settle(DEADLINE)).outcome, "busy", "the raid is settled and needs no more runs");
  } finally {
    f.database.close();
  }
});

test("an item of any quality that the writer saw in a loot window is part of the batch and is booked", async () => {
  const f = await openFixture();

  try {
    f.claim("m1", "Green Belt", "main");
    const night = await f.night();
    const officer = await f.device("officer");
    const belt = { slot: "C-1:1", item: "Green Belt", itemId: 11, quality: 2 };

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE), lootSeen(2, 2390, "One", [belt]),
      award(3, 2400, { ...belt, order: 1, revision: f.revision(), ...night.decide("ordinary", "main", ["m1"]).fields }), given(4, 2410, NAMES.m1, belt),
    ]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["C-1:1 delivered"]);
  } finally {
    f.database.close();
  }
});

test("must fail: an award whose claimant credit or turn differs from the bot's replay is not booked", async () => {
  const { f, shield, officer } = await shieldNight();

  try {
    const [first, ...rest] = shield.fields.claimants ?? [];

    if (first === undefined) throw new Error("No claimant");
    const rounded = { ...shield.fields, claimants: [{ ...first, credit_after: "-1/3" }, ...rest] };

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(2, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...rounded }), given(3, 2410, String(shield.fields.winner), SHIELD)]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 conflict"]);
    assert.match(String(f.rows("SELECT note FROM addon_awards")[0]?.["note"]), /-1\/2 turn \d+ after, and the addon sent .* and -1\/3 turn \d+ after/u);
  } finally {
    f.database.close();
  }
});

test("a season hold lists the award even without a loot batch", async t => {
  const { f, officer, events } = await shieldNight();
  t.after(() => f.database.close());
  f.database.exec("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, ledger_revision) VALUES (2, 'Old', 'closed', 'old', 'gm', '2026-01-01T00:00:00Z', 0)");
  f.database.exec("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (9001, 'Old Blade', 4, 'ordinary', 2)");
  await f.store(officer, INSTALL_ONE, [...events, lootSeen(4, 2200, "One", [{ slot: "Creature-0-1:9", item: "Old Blade", itemId: 9001 }])]);
  assert.equal((await f.settle(DEADLINE)).outcome, "waiting");
  assert.match(String(f.rows("SELECT payload FROM jobs WHERE id = 'prized-review:raid-1'")[0]?.["payload"]), /Shield/u);
  assert.deepEqual(f.rows("SELECT name, quality, first_raid_id, first_boss FROM qm_items WHERE item_id = 5001"), [{ name: "Shield", quality: null, first_raid_id: 1, first_boss: "One" }]);
});

test("a settled raid learns its new drops and posts one officer notice for the items that nobody reviewed (rule 33)", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    f.database.exec("INSERT INTO qm_items (item_id, name, quality, status) VALUES (9001, 'Old Blade', 4, 'ordinary')");
    await f.store(officer, INSTALL_ONE, events);
    await f.store(officer, INSTALL_ONE, [lootSeen(20, 2300, "One", [{ slot: "Creature-0-1:9", item: "Old Blade", itemId: 9001 }])]);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");

    assert.deepEqual(f.rows("SELECT item_id, name, status, first_raid_id, first_boss FROM qm_items WHERE item_id IN (5001, 9001) ORDER BY item_id"), [
      { item_id: 5001, name: "Shield", status: "unreviewed", first_raid_id: 1, first_boss: "One" },
      { item_id: 9001, name: "Old Blade", status: "ordinary", first_raid_id: null, first_boss: null },
    ]);
    const notices = f.rows("SELECT payload FROM jobs WHERE id = 'prized-review:raid-1'");

    assert.equal(notices.length, 1, "one notice for the raid");
    assert.match(String(notices[0]?.["payload"]), /Shield \(id 5001, Epic\), One/u);
    assert.doesNotMatch(String(notices[0]?.["payload"]), /Old Blade/u, "a reviewed item is not listed again");
    assert.match(String(notices[0]?.["payload"]), /https:\/\/tigerteam\.gg\/officers\/prized/u, "the notice links to the officer page");
  } finally {
    f.database.close();
  }
});

test("a raid with no new drop posts no review notice", async () => {
  const { f, officer, events } = await shieldNight();

  try {
    f.database.exec("INSERT INTO qm_items (item_id, name, quality, status) VALUES (5001, 'Shield', 4, 'ordinary')");
    await f.store(officer, INSTALL_ONE, events);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'prized-review:%'"), 0);
  } finally {
    f.database.close();
  }
});

test("craft-only uploads leave the open raid settlement unchanged and mixed uploads still settle loot", async t => {
  const { f, events, officer } = await shieldNight();

  t.after(() => f.database.close());
  const firstScan = craftEvent(20, NAMES.m3, RAID_START, { op: "rank", profession: "mining", skill: 225, max_skill: 300 });
  const invalid = { ...firstScan, seq: 21, recipes: [] };

  assert.deepEqual(await f.data.storeEvents(officer, INSTALL_ONE, [firstScan, invalid], UPLOAD), { stored: 2, rejected: 0, raids: [] });
  assert.deepEqual(f.rows("SELECT seq, valid, raid_id FROM addon_events ORDER BY seq"), [
    { seq: 20, valid: 1, raid_id: null }, { seq: 21, valid: 0, raid_id: null },
  ]);
  assert.deepEqual(f.rows("SELECT * FROM addon_raid_settlements"), []);
  const newScan = craftEvent(22, NAMES.m3, RAID_START + 1, { op: "rank", profession: "mining", skill: 226, max_skill: 300 });

  assert.deepEqual((await f.store(officer, INSTALL_TWO, [...events, newScan])).raids, [1]);
  const before = f.rows("SELECT * FROM addon_raid_settlements");
  const nextScan = craftEvent(23, NAMES.m3, RAID_START + 2, { op: "rank", profession: "mining", skill: 227, max_skill: 300 });

  assert.equal(before[0]?.["upload_generation"], 1);
  assert.deepEqual((await f.data.storeEvents(officer, INSTALL_ONE, [nextScan], UPLOAD)).raids, []);
  assert.deepEqual(f.rows("SELECT * FROM addon_raid_settlements"), before);
  assert.deepEqual(f.rows("SELECT skill FROM addon_character_crafts"), [{ skill: 227 }]);
  await f.settle();
  assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);
});
