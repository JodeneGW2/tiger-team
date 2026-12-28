import assert from "node:assert/strict";
import { test } from "node:test";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { ALREADY_WON_REASON } from "../../src/domain/addon-settlement.ts";
import { ALT_OF_M1, award, claims, DEADLINE, given, handoff, INSTALL_ONE, INSTALL_TWO, lootSeen, NAMES, OFFICER_NAMES, openFixture, roster, savedOrder, type Raider } from "./addon-fixture.ts";

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const HELM = { item: "Helm", itemId: 8001 } as const;

const logSchema = Schema.Array(Schema.Struct({ name: Schema.String, claim: Schema.String, source: Schema.String, at: Schema.Finite, reason: Schema.String, excluded: Schema.NullOr(Schema.String) }));

const decodeLog = Schema.decodeUnknownSync(logSchema);

const decodeInputs = Schema.decodeUnknownSync(Schema.Struct({ claims_event: Schema.String, claims: logSchema }));

type Fixture = Awaited<ReturnType<typeof openFixture>>;

function claimLog(f: Fixture, slot: string) {
  return decodeLog(JSON.parse(String(f.rows("SELECT claims FROM addon_awards WHERE slot_key = ?", slot)[0]?.["claims"])));
}

function note(f: Fixture, slot: string): string {
  return String(f.rows("SELECT note FROM addon_awards WHERE slot_key = ?", slot)[0]?.["note"]);
}

const need = (...members: readonly Raider[]) => members.map(member => ({ name: NAMES[member], claim: "main" as const }));

test("the replay uses the claims event with the highest seq from the writer at or before the award", async () => {
  for (const addonGroup of [["m1"], ["m1", "m2"]] as const) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const standin = await f.device("standin");
      const night = await f.night();
      const slot = "C-1:1";
      const decision = night.decide("ordinary", "main", [...addonGroup]);

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        claims(2, 2390, { slot, ...HELM, entries: need("m1", "m2") }),
        claims(3, 2395, { slot, ...HELM, entries: [...need("m1"), { name: NAMES.m2, claim: "pass", reason: "already-owned" }] }),
        award(4, 2400, { slot, ...HELM, order: 1, revision: f.revision(), ...decision.fields }),
        claims(5, 2405, { slot, ...HELM, entries: need("m1", "m2", "m3") }),
        given(6, 2410, NAMES[decision.winner], { slot, ...HELM }),
      ]);
      await f.store(standin, INSTALL_TWO, [roster(1, 600, EVERYONE), claims(9, 2399, { slot, ...HELM, entries: need("m2", "m3", "m4") })]);
      await f.settle();

      if (addonGroup.length === 1) {
        assert.deepEqual(f.awardStates(), [`${slot} delivered`], "the corrected claims: m1 alone, the award is free");
        assert.deepEqual(claimLog(f, slot).map(line => [line.name, line.claim, line.excluded]), [[NAMES.m1, "main", null], [NAMES.m2, "pass", null]]);
      } else {
        assert.deepEqual(f.awardStates(), [`${slot} conflict`], "must fail: an award from the claims before the correction");
        assert.match(note(f, slot), /replay of Helm/u);
      }
    } finally {
      f.database.close();
    }
  }
});

test("must fail: an award with no claims event of the deciding install is a conflict", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const standin = await f.device("standin");
    const decision = (await f.night()).decide("ordinary", "main", ["m1"]);

    await f.store(standin, INSTALL_TWO, [roster(1, 600, EVERYONE), claims(2, 2390, { slot: "C-1:1", ...HELM, entries: need("m1") })]);
    await f.store(officer, INSTALL_ONE, [roster(1, 600, EVERYONE), claims(2, 2390, { slot: "C-9:9", ...HELM, entries: need("m1") }), award(3, 2400, { slot: "C-1:1", ...HELM, order: 1, revision: f.revision(), ...decision.fields }), given(4, 2410, NAMES.m1, { slot: "C-1:1", ...HELM })]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["C-1:1 conflict"]);
    assert.match(note(f, "C-1:1"), /No claims came for Helm before its award/u);
    assert.match(note(f, "C-1:1"), /not the raid's loot writer also sent events/u);
    assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
  } finally {
    f.database.close();
  }
});

test("a claim from an alt, a stranger, a member absent from the group, or a member the game refuses does not count; an offline member in the group counts", async () => {
  const entries = [
    ...need("m1"),
    { name: ALT_OF_M1, claim: "main" as const },
    { name: "Stranger One", claim: "main" as const },
    ...need("m4", "m3", "m2"),
  ];

  for (const addonGroup of [["m1", "m3"], ["m1", "m3", "m4"]] as const) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const decision = (await f.night()).decide("ordinary", "main", [...addonGroup], { outside: [{ name: NAMES.m2, claim: "main", group: "main", included: false, reason: "Not eligible for loot." }] });
      const slot = "C-1:1";

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, [NAMES.m1, NAMES.m2, NAMES.m3, ALT_OF_M1, "Stranger One"], [NAMES.m3]),
        claims(2, 2390, { slot, ...HELM, entries }),
        award(3, 2400, { slot, ...HELM, order: 1, revision: f.revision(), ...decision.fields }),
        given(4, 2410, NAMES[decision.winner], { slot, ...HELM }),
      ]);
      await f.settle();

      if (addonGroup.length === 2) {
        assert.deepEqual(f.awardStates(), [`${slot} delivered`], "m1 and the offline m3 are the valid claims; the alt of m1 does not hide the main's claim");
        assert.deepEqual(claimLog(f, slot).map(line => [line.name, line.excluded]), [
          [NAMES.m1, null],
          [ALT_OF_M1, "Not the main character of the member."],
          ["Stranger One", "Not a raid-rank character in the guild records."],
          [NAMES.m4, "Not in the group of the decision."],
          [NAMES.m3, null],
          [NAMES.m2, "Not eligible for loot."],
        ]);
      } else {
        assert.deepEqual(f.awardStates(), [`${slot} conflict`], "must fail: the addon counted the absent m4");
        assert.match(note(f, slot), /replay of Helm/u);
        assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-conflict:%'"), 1, "one officer note");
      }
    } finally {
      f.database.close();
    }
  }
});

test("claims that the loot master set for a player with no addon count, and the log keeps every source for the officers", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const decision = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
    const slot = "C-1:1";

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      claims(2, 2390, { slot, ...HELM, entries: [
        { name: NAMES.m1, claim: "main", source: "lm_self" },
        { name: NAMES.m2, claim: "main", source: "lm_proxy" },
        { name: NAMES.m3, claim: "pass", source: "timeout" },
        { name: NAMES.m4, claim: "offspec", source: "addon" },
      ] }),
      award(3, 2400, { slot, ...HELM, order: 1, revision: f.revision(), ...decision.fields }),
      given(4, 2410, NAMES[decision.winner], { slot, ...HELM }),
    ]);
    await f.settle();
    assert.deepEqual(f.awardStates(), [`${slot} delivered`]);
    assert.deepEqual(claimLog(f, slot).map(line => [line.name, line.claim, line.source, line.excluded]), [
      [NAMES.m1, "main", "lm_self", null], [NAMES.m2, "main", "lm_proxy", null], [NAMES.m3, "pass", "timeout", null], [NAMES.m4, "offspec", "addon", null],
    ]);
    const inputs = decodeInputs(JSON.parse(String(f.rows("SELECT proposal_inputs FROM qm_drops")[0]?.["proposal_inputs"])));

    assert.equal(inputs.claims_event, `${INSTALL_ONE}:20`, "the claims event as stored (the fixture stores seq 2 as 20)");
    assert.deepEqual(inputs.claims.map(line => line.source), ["lm_self", "lm_proxy", "timeout", "addon"], "the drop keeps the claim sources too");
  } finally {
    f.database.close();
  }
});

test("two copies: the winner of a single-slot copy cannot claim the second copy of the batch; a ring that can be worn twice keeps the claim", async () => {
  async function night(options: { readonly multiSlot: boolean; readonly secondBatch: boolean; readonly addonKeepsWinner: boolean }) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const first = rule.decide("ordinary", "main", ["m1", "m2"]);
      const loser: Raider = first.winner === "m1" ? "m2" : "m1";
      const second = options.addonKeepsWinner ? rule.decide("ordinary", "main", ["m1", "m2"]) : rule.decide("ordinary", "main", [loser], { outside: [{ name: NAMES[first.winner], claim: "main", group: "main", included: false, reason: ALREADY_WON_REASON }] });
      const copy = (slot: string) => ({ slot, ...HELM, multiSlot: options.multiSlot, entries: need("m1", "m2") });
      const [one = "", two = ""] = savedOrder("One", [{ slot: "C-1:1" }, { slot: "C-1:2" }], f.revision());
      const windows = options.secondBatch ? [lootSeen(2, 2300, "One", [{ slot: one, ...HELM }]), lootSeen(3, 2310, "One", [{ slot: two, ...HELM }])] : [lootSeen(2, 2300, "One", [{ slot: one, ...HELM }, { slot: two, ...HELM }])];

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        ...windows,
        claims(4, 2390, copy(one)),
        claims(5, 2390, copy(two)),
        award(6, 2400, { slot: one, ...HELM, order: 1, revision: f.revision(), ...first.fields }),
        given(7, 2410, NAMES[first.winner], { slot: one, ...HELM }),
        award(8, 2420, { slot: two, ...HELM, order: 2, revision: f.revision(), ...second.fields }),
        given(9, 2430, NAMES[second.winner], { slot: two, ...HELM }),
      ]);
      await f.settle();

      return { states: f.awardStates().map(line => line.replace(one, "copy 1").replace(two, "copy 2")), log: claimLog(f, two).map(line => [line.name, line.excluded]), winner: first.winner, note: note(f, two) };
    } finally {
      f.database.close();
    }
  }

  const single = await night({ multiSlot: false, secondBatch: false, addonKeepsWinner: false });

  assert.deepEqual(single.states, ["copy 1 delivered", "copy 2 delivered"], "copy 2 goes to the next claimant, free");
  assert.deepEqual(single.log.find(([name]) => name === NAMES[single.winner]), [NAMES[single.winner], ALREADY_WON_REASON]);

  const kept = await night({ multiSlot: false, secondBatch: false, addonKeepsWinner: true });

  assert.deepEqual(kept.states, ["copy 1 delivered", "copy 2 conflict"], "must fail: the addon kept the winner in the group of copy 2");
  assert.match(kept.note, /replay of Helm/u);

  assert.deepEqual((await night({ multiSlot: true, secondBatch: false, addonKeepsWinner: true })).states, ["copy 1 delivered", "copy 2 delivered"], "Need on both rows of a multi-slot item keeps the copy-2 claim");
  assert.deepEqual((await night({ multiSlot: true, secondBatch: false, addonKeepsWinner: false })).states, ["copy 1 delivered", "copy 2 conflict"], "must fail: the addon dropped the kept claim");
  assert.deepEqual((await night({ multiSlot: false, secondBatch: true, addonKeepsWinner: true })).states, ["copy 1 delivered", "copy 2 delivered"], "a copy of another batch (another loot window) is a new claim");
});

test("rule 2: the third copy of a two-slot item excludes both earlier winners of the batch", async () => {
  async function night(addonKeepsWinners: boolean) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const first = rule.decide("ordinary", "main", ["m1", "m2", "m3"]);
      const second = rule.decide("ordinary", "main", ["m1", "m2", "m3"]);
      const excluded = [first.winner, second.winner].map(member => ({ name: NAMES[member], claim: "main", group: "main", included: false, reason: ALREADY_WON_REASON }));
      const rest = (["m1", "m2", "m3"] as const).filter(member => member !== first.winner && member !== second.winner);
      const third = addonKeepsWinners ? rule.decide("ordinary", "main", ["m1", "m2", "m3"]) : rule.decide("ordinary", "main", rest, { outside: excluded });
      const copy = (slot: string) => ({ slot, ...HELM, multiSlot: true, entries: need("m1", "m2", "m3") });
      const [one = "", two = "", three = ""] = savedOrder("One", [{ slot: "C-1:1" }, { slot: "C-1:2" }, { slot: "C-1:3" }], f.revision());

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE),
        lootSeen(2, 2300, "One", [{ slot: one, ...HELM }, { slot: two, ...HELM }, { slot: three, ...HELM }]),
        claims(4, 2390, copy(one)), claims(5, 2390, copy(two)), claims(6, 2390, copy(three)),
        award(7, 2400, { slot: one, ...HELM, order: 1, revision: f.revision(), ...first.fields }),
        given(8, 2410, NAMES[first.winner], { slot: one, ...HELM }),
        award(9, 2420, { slot: two, ...HELM, order: 2, revision: f.revision(), ...second.fields }),
        given(10, 2430, NAMES[second.winner], { slot: two, ...HELM }),
        award(11, 2440, { slot: three, ...HELM, order: 3, revision: f.revision(), ...third.fields }),
        given(12, 2450, NAMES[third.winner], { slot: three, ...HELM }),
      ]);
      await f.settle();

      return { states: f.awardStates().map(line => line.replace(one, "copy 1").replace(two, "copy 2").replace(three, "copy 3")), log: claimLog(f, three).map(line => [line.name, line.excluded]), winners: [first.winner, second.winner, third.winner] };
    } finally {
      f.database.close();
    }
  }

  const right = await night(false);

  assert.deepEqual(right.states, ["copy 1 delivered", "copy 2 delivered", "copy 3 delivered"]);
  assert.deepEqual(new Set(right.winners).size, 3, "three different winners");

  for (const winner of right.winners.slice(0, 2)) assert.deepEqual(right.log.find(([name]) => name === NAMES[winner]), [NAMES[winner], ALREADY_WON_REASON], "an earlier winner cannot claim the third copy");
  assert.deepEqual((await night(true)).states, ["copy 1 delivered", "copy 2 delivered", "copy 3 conflict"], "must fail: the addon kept an earlier winner for the third copy");
});

test("rule 4: a winner who stayed offline until the raid ended is replaced without a credit change, only when the group lists the winner offline", async () => {
  async function night(listedOffline: boolean) {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const slot = "C-1:1";
      const winner = rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false }).winner;
      const next: Raider = winner === "m1" ? "m2" : "m1";
      const replacement = rule.decide("ordinary", "main", [next], { outside: [{ name: NAMES[winner], claim: "main", group: "main", included: false, reason: "Did not reconnect before raid end." }] });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [{ slot, ...HELM }]), claims(3, 2390, { slot, ...HELM, entries: need("m1", "m2") }),
        roster(4, 2395, EVERYONE, listedOffline ? [NAMES[winner]] : []),
        award(5, 2400, { slot, ...HELM, order: 1, revision: f.revision(), ...replacement.fields }),
        given(6, 2410, NAMES[replacement.winner], { slot, ...HELM }),
      ]);
      await f.settle();

      return { states: f.awardStates(), winner, replaced: replacement.winner, log: claimLog(f, slot).map(line => [line.name, line.excluded]) };
    } finally {
      f.database.close();
    }
  }

  const offline = await night(true);

  assert.deepEqual(offline.states, ["C-1:1 delivered"]);
  assert.deepEqual(offline.log.find(([name]) => name === NAMES[offline.winner]), [NAMES[offline.winner], "Did not reconnect before raid end."]);
  assert.deepEqual((await night(false)).states, ["C-1:1 conflict"], "must fail: the group lists the member online, so the exclusion is not accepted");
});

test("claim revisions: each claimant takes the highest revision, and a revision from Need to Offspec is refused", async () => {
  async function night(variant: "pass" | "downgrade" | "none") {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const slot = "C-1:1";

      const second = Match.value(variant).pipe(
        Match.when("pass", () => [{ name: NAMES.m1, claim: "pass" as const, source: "lm_self" as const, reason: "already-owned" }]),
        Match.when("downgrade", () => [{ name: NAMES.m2, claim: "offspec" as const, source: "lm_self" as const, reason: "factual-pass" }]),
        Match.orElse(() => []),
      );

      const decided = variant === "pass" ? rule.decide("ordinary", "main", ["m2"], { deliver: false }) : rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [{ slot, ...HELM }]),
        claims(3, 2390, { slot, ...HELM, revision: 1, entries: need("m1", "m2") }),
        ...(second.length === 0 ? [] : [{ ...claims(4, 2395, { slot, ...HELM, revision: 2, entries: second }) }]),
        award(5, 2400, { slot, ...HELM, order: 1, revision: f.revision(), ...decided.fields, passes: variant === "pass" ? [NAMES.m1] : [] }),
        given(6, 2410, NAMES[decided.winner], { slot, ...HELM }),
      ]);
      await f.settle();

      return f.awardStates();
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night("pass"), ["C-1:1 delivered"], "the revision with a factual pass of m1 counts");
  assert.deepEqual(await night("downgrade"), ["C-1:1 delivered"], "Need to Offspec after the close is refused, so both claims stay Need");
  assert.deepEqual(await night("none"), ["C-1:1 delivered"], "a night with no revision still works");
});

test("must fail: rule 14: after the first close, a later claims event with no revision or a repeated revision can only add a factual pass, never change Pass to Need", async () => {
  async function night(later: "no revision" | "repeated revision" | "factual pass") {
    const f = await openFixture();

    try {
      const officer = await f.device("officer");
      const rule = await f.night();
      const slot = "C-1:1";
      const factual = later === "factual pass";
      const locked = factual ? need("m1", "m2") : [...need("m1"), { name: NAMES.m2, claim: "pass" as const, reason: "" }];
      const edit = factual ? [{ name: NAMES.m1, claim: "pass" as const, reason: "already-owned" }, ...need("m2")] : need("m1", "m2");
      const decided = rule.decide("ordinary", "main", [factual ? "m2" : "m1"], { deliver: false });

      await f.store(officer, INSTALL_ONE, [
        roster(1, 600, EVERYONE), lootSeen(2, 2300, "One", [{ slot, ...HELM }]),
        claims(3, 2390, { slot, ...HELM, entries: locked }),
        ...(later === "repeated revision" ? [claims(4, 2392, { slot, ...HELM, revision: 2, entries: locked }), claims(5, 2394, { slot, ...HELM, revision: 2, entries: edit })] : [claims(4, 2394, { slot, ...HELM, entries: edit })]),
        award(6, 2400, { slot, ...HELM, order: 1, revision: f.revision(), ...decided.fields, passes: [] }),
        given(7, 2410, NAMES[decided.winner], { slot, ...HELM }),
      ]);
      await f.settle();

      return { states: f.awardStates(), claimed: claimLog(f, slot).filter(line => line.excluded === null).map(line => `${line.name} ${line.claim}`).sort() };
    } finally {
      f.database.close();
    }
  }

  assert.deepEqual(await night("no revision"), { states: ["C-1:1 delivered"], claimed: [`${NAMES.m1} main`, `${NAMES.m2} pass`] }, "a second event with no revision cannot turn the Pass of m2 into Need");
  assert.deepEqual((await night("repeated revision")).states, ["C-1:1 delivered"], "a repeated revision 2 cannot turn the Pass of m2 into Need");
  assert.deepEqual((await night("factual pass")).claimed, [`${NAMES.m1} pass`, `${NAMES.m2} main`], "a factual pass of m1 after the close still counts, in a later event with no revision");
});

test("a copy that was not delivered keeps the winner's claim on the next copy", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const rule = await f.night();
    const first = rule.decide("ordinary", "main", ["m1", "m2"], { deliver: false });
    const second = rule.decide("ordinary", "main", ["m1", "m2"]);

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, EVERYONE),
      claims(2, 2390, { slot: "C-1:1", ...HELM, entries: need("m1", "m2") }),
      claims(3, 2390, { slot: "C-1:2", ...HELM, entries: need("m1", "m2") }),
      award(4, 2400, { slot: "C-1:1", ...HELM, order: 1, revision: f.revision(), ...first.fields }),
      award(6, 2420, { slot: "C-1:2", ...HELM, order: 2, revision: f.revision(), ...second.fields }),
      given(7, 2430, NAMES[second.winner], { slot: "C-1:2", ...HELM }),
    ]);
    assert.equal((await f.settle(DEADLINE)).outcome, "settled");
    assert.deepEqual(f.awardStates(), ["C-1:1 undelivered", "C-1:2 delivered"], "copy 1 was never given, so copy 2 replays from the confirmed state with both claims");
  } finally {
    f.database.close();
  }
});

test("after Take over loot, the new writer's claims decide its awards", async () => {
  const f = await openFixture();

  try {
    const officer = await f.device("officer");
    const standin = await f.device("standin");
    const rule = await f.night();
    const ring = rule.decide("ordinary", "main", ["m1"]);
    const belt = rule.decide("ordinary", "main", ["m3"]);

    const group = [...EVERYONE, OFFICER_NAMES.officer, OFFICER_NAMES.standin];

    await f.store(officer, INSTALL_ONE, [
      roster(1, 600, group), lootSeen(2, 2340, "One", [{ slot: "C-1:1", item: "Ring", itemId: 1 }]), claims(3, 2390, { slot: "C-1:1", item: "Ring", itemId: 1, entries: need("m1") }),
      award(4, 2400, { slot: "C-1:1", item: "Ring", itemId: 1, order: 1, revision: f.revision(), ...ring.fields }), given(5, 2410, NAMES.m1, { slot: "C-1:1", item: "Ring", itemId: 1 }),
      lootSeen(6, 2440, "Two", [{ slot: "C-2:1", item: "Belt", itemId: 2 }]),
      claims(7, 2490, { slot: "C-2:1", item: "Belt", itemId: 2, entries: need("m2") }),
    ]);
    await f.store(standin, INSTALL_TWO, [
      roster(1, 600, group), handoff(2, 2450, OFFICER_NAMES.standin, OFFICER_NAMES.officer), claims(3, 2495, { slot: "C-2:1", item: "Belt", itemId: 2, entries: need("m3") }),
      award(4, 2500, { slot: "C-2:1", item: "Belt", itemId: 2, order: 2, revision: f.revision(), ...belt.fields }), given(5, 2510, NAMES.m3, { slot: "C-2:1", item: "Belt", itemId: 2 }),
    ]);
    await f.settle();
    assert.deepEqual(f.awardStates(), ["C-1:1 delivered", "C-2:1 delivered"]);
    assert.deepEqual(claimLog(f, "C-2:1").map(line => line.name), [NAMES.m3], "the claims of the deciding install");
  } finally {
    f.database.close();
  }
});
