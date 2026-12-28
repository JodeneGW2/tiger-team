import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawEvent } from "../../src/domain/addon-sync.ts";
import { award, DEADLINE, given, INSTALL_ONE, INSTALL_TWO, NAMES, openFixture, RAID_END, roster } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const RAG = { slot: "Chest-0-5:1", item: "Rag", itemId: 7004 };

type Fixture = Awaited<ReturnType<typeof openFixture>>;

function note(seq: number, offset: number, to: string, item: { readonly slot: string | null; readonly item: string; readonly itemId: number | null }) {
  return { ...given(seq, offset, to, item), how: "manual_unclaimed" };
}

async function unclaimedNight(f: Fixture, notes: readonly RawEvent[]) {
  const officer = await f.device("officer");

  await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(3, 2400, { ...RAG, order: 1, revision: f.revision(), winner: null, ledger: null, boss: "" }), ...notes]);
}

const views = (f: Fixture, at = DEADLINE) => f.settlement.awards(1, at);

test("the first valid note of the writer after an unclaimed award is reported_to, before and after settlement, and changes no books", async () => {
  const f = await openFixture();

  try {
    const books = () => f.accounts().filter(row => !row.includes(" m5 "));
    const before = books();

    await unclaimedNight(f, [
      note(2, 2390, NAMES.m4, RAG),
      note(4, 2410, "Nobody Known", RAG),
      note(5, 2420, NAMES.m4, { ...RAG, item: "Cloak", itemId: 7005 }),
      note(6, 2430, NAMES.m4, { ...RAG, slot: "Chest-0-5:2" }),
      note(7, 2440, NAMES.m4, { ...RAG, slot: null }),
      note(8, 2450, NAMES.m2, RAG),
      note(9, 2460, NAMES.m3, RAG),
    ]);

    const [pending] = await views(f);

    assert.equal(pending?.state, "pending");
    assert.equal(pending?.reported_to, NAMES.m2, "not the note before the award, an unknown name, another item, another slot or no slot, and not the later note");
    assert.equal(pending?.given_to, null);

    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Chest-0-5:1 unclaimed"]);
    const [settled] = await views(f);

    assert.deepEqual([settled?.state, settled?.winner, settled?.ledger, settled?.given_to, settled?.reported_to], ["unclaimed", null, null, null, NAMES.m2]);
    assert.deepEqual(books(), before, "no credit or turn changes");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0, "the copy is no win");
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "the note opens no incident");
  } finally {
    f.database.close();
  }
});

test("a trade note preserves the first observed recipient of the same unclaimed copy", async () => {
  const f = await openFixture();

  try {
    await unclaimedNight(f, [
      given(4, 2410, NAMES.m1, RAG),
      note(5, 2420, NAMES.m2, RAG),
    ]);
    const [view] = await views(f);

    assert.deepEqual([view?.given_to, view?.reported_to], [NAMES.m1, NAMES.m2]);
    await f.settle(DEADLINE);
    assert.deepEqual(f.awardStates(), ["Chest-0-5:1 unclaimed"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0);
  } finally {
    f.database.close();
  }
});

test("an unclaimed award with no note, or with only an invalid note, has no reported_to", async () => {
  const f = await openFixture();

  try {
    await unclaimedNight(f, [note(4, 2410, "Nobody Known", RAG)]);
    const [view] = await views(f);

    assert.ok(view);
    assert.equal("reported_to" in view, false);
  } finally {
    f.database.close();
  }
});

test("must fail: a note of a PC that is not the raid's writer is not reported_to", async () => {
  const f = await openFixture();

  try {
    const standin = await f.device("standin");

    await unclaimedNight(f, []);
    await f.store(standin, INSTALL_TWO, [roster(1, 610, EVERYONE), note(2, 2410, NAMES.m2, RAG)]);
    assert.equal((await views(f))[0]?.reported_to, undefined);
  } finally {
    f.database.close();
  }
});

test("a settled item takes nothing from a different item that replaced it in the same slot", async () => {
  const f = await openFixture();

  try {
    const CLOAK = { ...RAG, item: "Cloak", itemId: 7005 };
    const afterEnd = (minutes: number) => new Date((RAID_END + minutes * 60) * 1000).toISOString();
    const officer = await f.device("officer");

    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(3, 2400, { ...RAG, order: 1, revision: f.revision(), winner: null, ledger: null, boss: "" }), note(4, 2410, NAMES.m2, RAG)], afterEnd(1));
    assert.equal((await f.settle(afterEnd(11))).outcome, "settled");
    assert.equal((await views(f, afterEnd(12)))[0]?.reported_to, NAMES.m2, "the settled Rag keeps the note of its own copy");

    await f.store(officer, INSTALL_ONE, [award(10, 2500, { ...CLOAK, order: 1, revision: f.revision(), winner: null, ledger: null, boss: "" }), note(11, 2510, NAMES.m3, CLOAK)], afterEnd(30));
    const [view] = await views(f, afterEnd(31));

    assert.deepEqual([view?.item_id, view?.state], [7004, "unclaimed"]);
    assert.equal(view?.reported_to, undefined, "the Cloak note is not the note of the Rag");
  } finally {
    f.database.close();
  }
});

async function shieldNight(f: Fixture, deliveries: (winner: string, item: { readonly slot: string; readonly item: string; readonly itemId: number }) => readonly RawEvent[]) {
  f.claim("m1", "Shield", "main");
  const officer = await f.device("officer");
  const decision = (await f.night()).decide("ordinary", "main", ["m1"]);
  const item = { slot: "Creature-0-1:1", item: "Shield", itemId: 7003 };

  await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), award(3, 2400, { ...item, order: 1, revision: f.revision(), ...decision.fields }), ...deliveries(NAMES[decision.winner], item)]);
}

test("must fail: a manual note is no delivery, also to the winner of a claimed award", async () => {
  const f = await openFixture();

  try {
    await shieldNight(f, (winner, item) => [note(4, 2410, winner, item)]);
    const [view] = await views(f);

    assert.deepEqual([view?.state, view?.given_to, view?.reported_to], ["pending", null, undefined]);
    assert.equal((await f.settle()).outcome, "waiting");
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 undelivered"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
  } finally {
    f.database.close();
  }
});

test("control: the same note as a trade delivers the claimed award", async () => {
  const f = await openFixture();

  try {
    await shieldNight(f, (winner, item) => [given(4, 2410, winner, item)]);
    assert.equal((await views(f))[0]?.given_to, NAMES.m1);
    await f.settle(DEADLINE);
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);
  } finally {
    f.database.close();
  }
});

test("a manual note to another character is no wrong delivery of a delivered award, and given_to stays the observed one", async () => {
  const f = await openFixture();

  try {
    await shieldNight(f, (winner, item) => [given(4, 2410, winner, item), note(5, 2420, NAMES.m2, item)]);
    const [view] = await views(f);

    assert.deepEqual([view?.given_to, view?.reported_to], [NAMES.m1, undefined]);
    await f.settle(DEADLINE);
    assert.deepEqual(f.awardStates(), ["Creature-0-1:1 delivered"]);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot_incidents"), 0, "no wrong delivery");
    assert.equal((await views(f))[0]?.given_to, NAMES.m1);
  } finally {
    f.database.close();
  }
});

test("a pending named award that went to another character keeps that character in given_to for an addon reload", async () => {
  const f = await openFixture();

  try {
    await shieldNight(f, (winner, item) => [given(4, 2410, winner === NAMES.m2 ? NAMES.m3 : NAMES.m2, item)]);
    const [view] = await views(f);

    assert.deepEqual([view?.state, view?.winner, view?.given_to], ["pending", NAMES.m1, NAMES.m2]);
  } finally {
    f.database.close();
  }
});
