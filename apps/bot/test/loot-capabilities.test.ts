import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import type { ItemPreview } from "../src/domain/quartermaster.ts";
import type { DropView, LedgerStandings, MemberStanding, Season, SeasonAward, StandingRow } from "../src/stores/quartermaster-store.ts";
import type { GearBisRow, GearOutcome } from "../src/stores/gear-store.ts";
import type { LootItem as PrizedItem } from "../src/stores/qm-items-store.ts";
import { credit } from "@tiger/core/quartermaster";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { runCapability as run, runFake } from "./run-effect.ts";

import type { RequestEnv } from "../src/bot-requests.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, type Capability, type Contract, type FailureOf, type Operations, type Stop } from "../src/capabilities/contract.ts";
import {
  AddonDownloads, AddonGuide, AttendanceBook, bisList, GearLists, LootBook, LootCaller, LootIncidents, LootStanding, lootAddonDownloads, lootGuide, lootHistory, lootItem, lootStandings, myAttendance, myLoot,
  myLootIncidents, prizedLootList, type IncidentLine, type LootServices, type PublishedDownloads,
} from "../src/capabilities/loot.ts";
import {
  bisListContract, GEAR_MESSAGES, GUIDE_SECTION_IDS, lootAddonDownloadsContract, lootGuideContract, lootHistoryContract, lootItemContract, lootStandingsContract, myAttendanceContract,
  myLootContract, myLootIncidentsContract, noSeason, notActive, notAGuildMember, prizedLootListContract, unknownWinner, type GuideSection,
} from "../src/capabilities/loot-contracts.ts";
import { chatTool, type Chat } from "../src/capabilities/chat-tool.ts";
import { LOOT_GUIDE_SECTION_IDS } from "../src/loot-guide-data.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-15T12:00:00.000Z";

const CALLER = "300000000000000001";

const OTHER = "300000000000000002";

const SEASON: Season = { id: 7, name: "Season 1", seed: "seed", started_at: "2026-11-01T00:00:00.000Z", ledger_revision: 3 };

const unexpected = (what: string) => Effect.die(new Error(`unexpected read: ${what}`));

const NO_SECTIONS: readonly GuideSection[] = [];

const NOTHING = {
  active: Effect.succeed(true),
  book: {
    season: unexpected("season"), preview: () => unexpected("preview"), lastAward: () => unexpected("lastAward"), lists: () => unexpected("lists"),
    memberByName: () => unexpected("memberByName"), awards: () => unexpected("awards"), prized: unexpected("prized"), guild: () => unexpected("guild"),
  } satisfies LootBook["Service"],
  standing: { read: () => unexpected("standing") } satisfies LootStanding["Service"],
  gear: { bis: () => unexpected("bis") } satisfies GearLists["Service"],
  attendance: { read: () => unexpected("attendance") } satisfies AttendanceBook["Service"],
  incidents: { read: () => unexpected("incidents") } satisfies LootIncidents["Service"],
  guide: { policyUrl: "https://guild.test/policy", addonUrl: "https://guild.test/addon", sections: NO_SECTIONS },
  downloads: { mayInstall: unexpected("mayInstall"), isOfficer: unexpected("isOfficer"), published: unexpected("published"), origin: "https://guild.test", page: "https://guild.test/addon" } satisfies AddonDownloads["Service"],
};

interface Parts {
  readonly active?: Effect.Effect<boolean>;
  readonly book?: Partial<LootBook["Service"]>;
  readonly standing?: Partial<LootStanding["Service"]>;
  readonly gear?: Partial<GearLists["Service"]>;
  readonly attendance?: Partial<AttendanceBook["Service"]>;
  readonly incidents?: Partial<LootIncidents["Service"]>;
  readonly guide?: Partial<AddonGuide["Service"]>;
  readonly downloads?: Partial<AddonDownloads["Service"]>;
}

function services(parts: Parts = {}): Context.Context<LootServices> {
  const active = parts.active ?? NOTHING.active;

  return Context.make(LootCaller, { memberId: CALLER, isActiveMember: active }).pipe(
    Context.add(LootBook, { ...NOTHING.book, ...parts.book }),
    Context.add(LootStanding, { ...NOTHING.standing, ...parts.standing }),
    Context.add(GearLists, { ...NOTHING.gear, ...parts.gear }),
    Context.add(AttendanceBook, { ...NOTHING.attendance, ...parts.attendance }),
    Context.add(LootIncidents, { ...NOTHING.incidents, ...parts.incidents }),
    Context.add(AddonGuide, { ...NOTHING.guide, ...parts.guide }),
    Context.add(AddonDownloads, { ...NOTHING.downloads, ...parts.downloads }),
    Context.add(RequestTime, { now: NOW }),
  );
}

function refusalOf<F>(answer: Result.Result<unknown, F>): F {
  assert.ok(Result.isFailure(answer), "a refusal");

  return answer.failure;
}

function answerOf<A>(answer: Result.Result<A, unknown>): A {
  assert.ok(Result.isSuccess(answer), "an answer");

  return answer.success;
}

type ChatContract = Contract & { readonly parameters: object; readonly chat: Chat };

function ask<C extends ChatContract, E extends FailureOf<C> | Stop>(capability: Capability<C, LootServices | Operations, E>, parts: Parts, args: string): Promise<string> {
  return runFake(chatTool(capability, services(parts)).run(args));
}

async function refuses<C extends Contract, E extends FailureOf<C> | Stop>(capability: Capability<C, LootServices | Operations, E>, input: Schema.Json): Promise<void> {
  const answer = await run(capability, input, services());

  assert.ok(refusalOf(answer) instanceof InvalidInput, `${capability.contract.name} ${JSON.stringify(input)}`);
}

test("the twelve loot tools keep their names, order, function type and default access", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  // SAFETY: the definitions are built without a read, so the toolbox needs no binding of the environment.
  const tools = effectTools(d1, lootGearTools({} as RequestEnv, { requestId: "synthetic-read", requester: CALLER, now: NOW }));
  const definitions = tools.map(tool => tool.definition);

  assert.deepEqual(definitions.map(definition => definition.function.name), ["legendary_chains", "my_legendary", "my_loot", "loot_item", "loot_standings", "loot_history", "prized_loot_list", "loot_guide", "loot_addon_downloads", "bis_list", "my_attendance", "my_loot_incidents"]);
  assert.ok(definitions.every(definition => definition.type === "function"));
  assert.ok(tools.every(tool => tool.access === undefined));
});

test("each contract takes its access from the registry, and the guide ids are those of the generated guide", () => {
  const contracts = [myLootContract, lootItemContract, lootStandingsContract, lootHistoryContract, prizedLootListContract, lootGuideContract, lootAddonDownloadsContract, bisListContract, myAttendanceContract, myLootIncidentsContract];

  for (const contract of contracts) assert.deepEqual(contract.access, AGENT_TOOLS[contract.name], contract.name);

  for (const name of ["my_loot", "loot_item", "loot_standings", "loot_history", "prized_loot_list", "my_attendance", "my_loot_incidents"] as const) assert.deepEqual(AGENT_TOOLS[name], { access: "read", who: "member", where: "anywhere", private: true });

  assert.deepEqual(contracts.map(contract => contract.annotations), contracts.map(() => ({ readOnly: true, destructive: false, idempotent: true, openWorld: false })));
  assert.deepEqual([...GUIDE_SECTION_IDS], [...LOOT_GUIDE_SECTION_IDS]);
});

const standing = (ledger: "ordinary" | "prized" | "offspec", position: number): MemberStanding["ledgers"][number] => ({ ledger, credit: credit(position === 1 ? 3n : 0n, 4n), position, members: 12 });

const MEMBER_STANDING: MemberStanding = { season: SEASON, qualified: true, creditedRaids: 8, ledgers: [standing("ordinary", 1), standing("prized", 4)] };

const NEED: NonNullable<ItemPreview["need"]> = { group: "qualified main", ledger: "prized" };

const LAST_AWARD: DropView = {
  raidTitle: "Onyx Karazhan",
  drop: {
    id: 1, season_id: SEASON.id, raid_id: 4, boss: "Moroes", item_name: "Fixture Blade", prized: true, state: "delivered", winner_id: OTHER,
    result: {
      group: "qualified main", ledger: "prized", contested: true, winnerId: OTHER,
      entries: [
        { memberId: OTHER, name: "Garrick", claim: "main", qualified: true, inGroup: true, reason: "Highest credit.", before: { num: "3", den: "4", turn: 2 } },
        { memberId: CALLER, name: "Rowan", claim: "offspec", qualified: true, inGroup: false, reason: "Offspec loses to main." },
      ],
    },
  },
};

const row = (memberId: string, name: string, position: number, extra: Partial<StandingRow> = {}): StandingRow => ({ position, memberId, displayName: name, name, class: "warrior", credit: "+1/4", creditDecimal: 0.25, turn: position, wins: 1, qualified: true, isNew: false, ...extra });

const LISTS: LedgerStandings = { ordinary: [row(OTHER, "Garrick", 1), row(CALLER, "Rowan", 2, { isNew: true, qualified: false })], prized: [], offspec: [] };

const AWARD: SeasonAward = {
  id: 9, at: NOW, raidId: 4, raid: "Onyx Karazhan", raidDate: "2026-12-10T01:00:00.000Z", boss: "Moroes", itemId: 5001, itemName: "Fixture Blade", quality: 4, winnerId: OTHER, winner: "Garrick", winnerClass: "warrior",
  kind: "prized", ledger: "prized", group: "qualified main", claimantCount: 2, change: "-3/4", changeDecimal: -0.75, reason: "Highest credit.",
  claimants: [{ memberId: OTHER, name: "Garrick", claim: "main", inGroup: true, creditBefore: "+3/4", turnBefore: 2, reason: "Highest credit." }, { memberId: CALLER, name: "Rowan", claim: "offspec", inGroup: false, creditBefore: null, turnBefore: null, reason: "Offspec loses." }],
};

const INCIDENT: IncidentLine = {
  id: 3, kind: "wrong_delivery", raidId: 4, itemName: "Fixture Blade", slotKey: null, dropId: 1, fromMemberId: OTHER, fromName: "Garrick", toMemberId: CALLER, toName: "Rowan", summary: "Sent to the wrong raider.",
  source: "officer", recordedBy: OTHER, recordedAt: "2026-12-11T00:00:00.000Z", resolution: null, resolvedBy: null, resolvedAt: null, line: "#3 Wrong delivery · Fixture Blade (Garrick to Rowan) · Sent to the wrong raider. · open",
};

const PRIZED: PrizedItem = { id: 1, item_id: 5001, name: "Fixture Blade", quality: 4, status: "prized", season_id: SEASON.id, first_raid_id: 4, first_boss: "Moroes", first_seen_at: NOW };

const SECTIONS: readonly GuideSection[] = [
  { id: "raiders", title: "Raiders", tab: "Raiders", summary: "Set up and claim.", topics: [{ heading: "Install", text: "Run the installer." }, { heading: "Claim", text: "Press Need in the window." }] },
  { id: "privacy", title: "Privacy", tab: "Privacy", summary: "What is kept.", topics: [{ heading: "Data", text: "Stored in Cloudflare D1." }] },
];

const bisRow = (listId: number, className: string, slot: string, extra: Partial<GearBisRow> = {}): GearBisRow => ({
  list_id: listId, class: className, spec: "holy", phase: "phase 1", version: 2, item_slot: slot, rank: 1, item_id: 1, item_name: `${slot} item`, item_url: null, item_source: "Karazhan", kb_doc_id: "kb", kb_title: "BiS", kb_source: "wowhead", ...extra,
});

test("a caller who is not an active member gets the refusal alone, also when the read would fail, and the read result is dropped", async () => {
  const gone = { active: Effect.succeed(false), book: { season: Effect.die(new Error("synthetic read fault")), prized: Effect.die(new Error("synthetic read fault")) }, standing: { read: () => Effect.die(new Error("synthetic read fault")) }, attendance: { read: () => Effect.die(new Error("synthetic read fault")) }, incidents: { read: () => Effect.die(new Error("synthetic read fault")) } };

  const answers: Result.Result<unknown, { readonly error: string } | InvalidInput>[] = [await run(myLoot, {}, services(gone)), await run(lootItem, { item: "Fixture Blade" }, services(gone)), await run(lootStandings, { ledger: "ordinary" }, services(gone)), await run(lootHistory, { limit: 10 }, services(gone)),
    await run(prizedLootList, {}, services(gone)), await run(myAttendance, { limit: 10 }, services(gone)), await run(myLootIncidents, {}, services(gone)), await run(lootAddonDownloads, {}, services(gone))];

  for (const answer of answers) assert.deepEqual(refusalOf(answer), notActive);
});

test("a fault of the read of an active member, a fault of the member check, and LeaseLost reject with their own error", async () => {
  const fault = new Error("synthetic read fault");
  const leaseLost = new LeaseLost("closed");
  await assert.rejects(run(myLoot, {}, services({ standing: { read: () => Effect.die(fault) } })), error => error === fault);
  await assert.rejects(run(myAttendance, { limit: 10 }, services({ attendance: { read: () => Effect.die(fault) } })), error => error === fault);
  await assert.rejects(run(myLootIncidents, {}, services({ incidents: { read: () => Effect.die(fault) } })), error => error === fault);
  await assert.rejects(run(myLoot, {}, services({ active: Effect.die(fault), standing: { read: () => Effect.succeed({ status: "ok" as const, standing: null }) } })), error => error === fault);
  await assert.rejects(run(myLoot, {}, services({ active: Effect.succeed(false), standing: { read: () => Effect.die(leaseLost) } })), error => error === leaseLost);
});

test("the member check and the read start together", async () => {
  const events: string[] = [];

  const step = (name: string) => Effect.promise(async () => {
    events.push(`${name}:start`);
    await new Promise(resolve => setTimeout(resolve, 0));
    events.push(`${name}:end`);
  });

  await run(myLoot, {}, services({ active: step("check").pipe(Effect.as(true)), standing: { read: () => step("read").pipe(Effect.as({ status: "ok" as const, standing: null })) } }));
  assert.deepEqual(events.slice(0, 2).sort(), ["check:start", "read:start"]);

  events.length = 0;
  await run(myAttendance, { limit: 10 }, services({ active: step("check").pipe(Effect.as(true)), attendance: { read: () => step("read").pipe(Effect.as({ status: "ok" as const, raids: [], totals: [] })) } }));
  assert.deepEqual(events, ["check:start", "check:end", "read:start", "read:end"], "my_attendance finishes the member check before its single guarded read");

  events.length = 0;
  await run(myLootIncidents, {}, services({ active: step("check").pipe(Effect.as(true)), incidents: { read: () => step("read").pipe(Effect.as({ status: "ok" as const, incidents: [] })) } }));
  assert.deepEqual(events, ["check:start", "check:end", "read:start", "read:end"], "my_loot_incidents finishes the member check before its single guarded read");
});

test("my_loot reads the caller's own record with the time of the request, says when no season is open, and refuses denied reads", async () => {
  const calls: string[] = [];
  const standingService = { read: (now: string) => Effect.sync(() => (calls.push(now), { status: "ok" as const, standing: MEMBER_STANDING })) };
  const record = answerOf(await run(myLoot, {}, services({ standing: standingService })));

  assert.deepEqual(calls, [NOW]);
  assert.deepEqual(record, { season: "Season 1", qualified: true, creditedRaids: 8, qualifiesAfterRaids: 6, ledgers: [{ ledger: "ordinary", credit: "+3/4", turn: 1, of: 12 }, { ledger: "prized", credit: "0", turn: 4, of: 12 }], note: undefined });

  const none = answerOf(await run(myLoot, {}, services({ standing: { read: () => Effect.succeed({ status: "ok" as const, standing: null }) } })));
  assert.deepEqual(none, noSeason);

  const fresh = answerOf(await run(myLoot, {}, services({ standing: { read: () => Effect.succeed({ status: "ok" as const, standing: { ...MEMBER_STANDING, ledgers: [] } }) } })));
  assert.equal("note" in fresh ? fresh.note : "", "The caller joins each ledger at the back when they first claim.");

  assert.deepEqual(refusalOf(await run(myLoot, {}, services({ standing: { read: () => Effect.succeed({ status: "denied" as const }) } }))), notActive);
});

test("loot_item gives the preview of a Need claim and the last award with the claims, and names no winner it cannot find", async () => {
  const calls: unknown[] = [];

  const book = {
    preview: (item: string, now: string): Effect.Effect<ItemPreview> => Effect.sync(() => (calls.push(["preview", item, now]), { itemName: "Fixture Blade", prized: true, need: NEED, standing: standing("prized", 4) })),
    lastAward: (item: string) => Effect.sync(() => (calls.push(["last", item]), LAST_AWARD)),
  };

  const read = answerOf(await run(lootItem, { item: "  fixture blade " }, services({ book })));

  assert.deepEqual(calls, [["preview", "fixture blade", NOW], ["last", "fixture blade"]], "the item is trimmed once and both reads get it");
  assert.deepEqual(read.ifYouClaimNeed, { group: "qualified main", ledger: "prized", yourRecord: { credit: "0", turn: 4, of: 12 } });
  assert.equal(read.lastAward?.winner, "Garrick");
  assert.deepEqual(read.lastAward?.entries.map(entry => [entry.name, entry.credit, entry.turn]), [["Garrick", "+3/4", 2], ["Rowan", null, null]]);
  assert.equal(read.note, "A preview from the current record. The claims in the game decide.");

  const unseen = answerOf(await run(lootItem, { item: "Plain Ring" }, services({ book: { preview: () => Effect.succeed({ itemName: "Plain Ring", prized: false, need: null, standing: null }), lastAward: () => Effect.succeed(null) } })));
  assert.deepEqual(unseen, { item: "Plain Ring", prized: false, ifYouClaimNeed: null, lastAward: null, note: "The loot season has not started." });
});

test("loot_standings reads one list of the open season and marks the caller's own row", async () => {
  const calls: unknown[] = [];

  const book = {
    season: Effect.succeed(SEASON),
    lists: (seasonId: number, now: string) => Effect.sync(() => (calls.push([seasonId, now]), LISTS)),
  };

  const read = answerOf(await run(lootStandings, {}, services({ book })));

  assert.deepEqual(calls, [[7, NOW]]);
  assert.ok("rows" in read);
  assert.equal(read.ledger, "ordinary", "the ledger is ordinary unless the caller names one");
  assert.deepEqual(read.you, { position: 2, credit: "+1/4", turn: 2, wins: 1, qualified: false, new: true });
  assert.deepEqual(read.rows.map(entry => entry.name), ["Garrick", "Rowan"]);

  const prized = answerOf(await run(lootStandings, { ledger: "prized" }, services({ book })));
  assert.ok("rows" in prized);
  assert.deepEqual([prized.members, prized.you, prized.rows], [0, null, []]);

  assert.deepEqual(answerOf(await run(lootStandings, {}, services({ book: { season: Effect.succeed(null) } }))), noSeason);
});

test("loot_history filters by winner and item, puts the season before the winner, and refuses a name that no member has", async () => {
  const filters: unknown[] = [];
  const book = { season: Effect.succeed(SEASON), memberByName: (name: string) => Effect.succeed(name === "Garrick" ? OTHER : null), awards: (filter: Parameters<LootBook["Service"]["awards"]>[0]) => Effect.sync(() => (filters.push(filter), [AWARD])) };

  const read = answerOf(await run(lootHistory, { member: "Garrick", item: "Fixture Blade", limit: 5 }, services({ book })));

  assert.deepEqual(filters, [{ seasonId: 7, memberId: OTHER, itemName: "Fixture Blade", limit: 5 }]);
  assert.ok("season" in read && read.season !== null);
  assert.deepEqual(read.awards[0], {
    date: AWARD.raidDate, raid: "Onyx Karazhan", boss: "Moroes", item: "Fixture Blade", winner: "Garrick", kind: "prized", ledger: "prized", group: "qualified main", claimants: 2, creditChange: "-3/4", reason: "Highest credit.",
    entries: [{ name: "Garrick", claim: "main", credit: "+3/4", turn: 2, reason: "Highest credit." }, { name: "Rowan", claim: "offspec", credit: null, turn: null, reason: "Offspec loses." }],
  });
  assert.equal(read.note, "The newest first. A change is the credit change of the winner; null means nobody else claimed.");

  filters.length = 0;
  await run(lootHistory, { limit: 10 }, services({ book }));
  assert.deepEqual(filters, [{ seasonId: 7, memberId: undefined, itemName: undefined, limit: 10 }], "no filter reaches the read as no filter");

  assert.deepEqual(refusalOf(await run(lootHistory, { member: "Nobody Atall", limit: 10 }, services({ book }))), unknownWinner);
  assert.deepEqual(answerOf(await run(lootHistory, { member: "Nobody Atall", limit: 10 }, services({ book: { ...book, season: Effect.succeed(null) } }))), noSeason, "no season is said before an unknown name");

  const empty = answerOf(await run(lootHistory, { limit: 10 }, services({ book: { ...book, awards: () => Effect.succeed([]) } })));
  assert.ok("note" in empty);
  assert.equal(empty.note, "No award matches.");
});

test("prized_loot_list gives the published list with its version", async () => {
  const read = answerOf(await run(prizedLootList, {}, services({ book: { prized: Effect.succeed({ revision: 12, items: [PRIZED, { ...PRIZED, id: 2, item_id: null, name: "Plain Cloak" }] }) } })));

  assert.deepEqual(read, { version: 12, prized: [{ name: "Fixture Blade", itemId: 5001 }, { name: "Plain Cloak", itemId: null }], note: "Legendary items are prized without a list entry. A change applies from the next raid." });
  assert.equal("assigned" in read, false);
});

test("loot_guide needs no member and reads the section, the matching topics or the list of sections, in that order", async () => {
  const guide = { sections: SECTIONS };
  const unseen = services({ active: Effect.succeed(false), guide });

  const overview = answerOf(await run(lootGuide, {}, unseen));
  assert.deepEqual(overview, { policyUrl: "https://guild.test/policy", addonUrl: "https://guild.test/addon", sections: [{ id: "raiders", title: "Raiders", summary: "Set up and claim." }, { id: "privacy", title: "Privacy", summary: "What is kept." }] });

  const one = answerOf(await run(lootGuide, { section: "privacy", query: "installer" }, unseen));
  assert.equal(one.section?.id, "privacy", "a section wins over a query");
  assert.equal(one.matches, undefined);

  const found = answerOf(await run(lootGuide, { query: "PRESS need" }, unseen));
  assert.deepEqual(found.matches, [{ id: "raiders", title: "Raiders", topics: [SECTIONS[0]?.topics[1]] }]);
  assert.equal(found.sections?.length, 2);

  assert.deepEqual(answerOf(await run(lootGuide, { query: "a" }, unseen)).matches, [], "a word of one letter matches nothing");
  assert.equal(answerOf(await run(lootGuide, { section: "faq" }, unseen)).section, null, "a section that the guide lacks is null");
});

const BUILDS = { version: "1.4.0", builds: [{ system: "Windows", file: "qm-installer-1.4.0-windows-amd64.exe", bytes: 1_000, url: "https://guild.test/downloads/qm-installer-1.4.0-windows-amd64.exe" }] };

const PUBLISHED: PublishedDownloads = { addonVersion: "2.0.0", installer: BUILDS, uploader: { version: "1.4.1", builds: [] } };

test("loot_addon_downloads shows the installer to a member, adds the uploader for an officer, and says when nothing is published", async () => {
  const downloads = { mayInstall: Effect.succeed(true), isOfficer: Effect.succeed(false), published: Effect.succeed<PublishedDownloads | null>(PUBLISHED) };

  const member = answerOf(await run(lootAddonDownloads, {}, services({ downloads })));
  assert.ok(member.published);
  assert.deepEqual([member.addonVersion, member.raiderInstaller, member.raiderPage, "officerUploader" in member, "officerPage" in member], ["2.0.0", BUILDS, "https://guild.test/addon", false, false]);

  const officer = answerOf(await run(lootAddonDownloads, {}, services({ downloads: { ...downloads, isOfficer: Effect.succeed(true) } })));
  assert.ok(officer.published);
  assert.deepEqual([officer.officerUploader, officer.officerPage], [PUBLISHED.uploader, "https://guild.test/officers/addon"]);

  const none = answerOf(await run(lootAddonDownloads, {}, services({ downloads: { ...downloads, published: Effect.succeed(null) } })));
  assert.deepEqual(none, { published: false, page: "https://guild.test/addon", message: "The downloads are not published yet. Try again after the next release." });

  assert.deepEqual(refusalOf(await run(lootAddonDownloads, {}, services({ downloads: { ...downloads, mayInstall: Effect.succeed(false) } }))), notAGuildMember);
  assert.deepEqual(refusalOf(await run(lootAddonDownloads, {}, services({ active: Effect.succeed(false), downloads }))), notActive, "an inactive caller gets that refusal first");
  assert.equal(answerOf(await run(lootAddonDownloads, {}, services({ downloads: { ...downloads, published: Effect.succeed({ ...PUBLISHED, installer: null }) } }))).published, true);
});

test("bis_list groups the rows by list, filters by class, caps the rows and refuses with the words of the outcome", async () => {
  const outcome = (value: GearOutcome, rows: readonly GearBisRow[]) => ({ gear: { bis: () => Effect.succeed({ outcome: value, rows }) } });
  const rows = [bisRow(1, "priest", "head"), bisRow(1, "priest", "neck"), bisRow(2, "paladin", "head", { version: 3 })];

  const both = answerOf(await run(bisList, {}, services(outcome("ok", rows))));
  assert.equal(both.lists.length, 2);
  assert.deepEqual(both.lists[0], { class: "priest", spec: "holy", phase: "phase 1", version: 2, items: [{ slot: "head", item: "head item", source: "Karazhan", url: null }, { slot: "neck", item: "neck item", source: "Karazhan", url: null }] });
  assert.equal(both.truncated, false);

  const priest = answerOf(await run(bisList, { class: "Priest" }, services(outcome("ok", rows))));
  assert.deepEqual(priest.lists.map(list => list.class), ["priest"]);

  const specs: unknown[] = [];
  await run(bisList, { spec: "holy" }, services({ gear: { bis: spec => Effect.sync(() => (specs.push(spec), { outcome: "ok" as const, rows })) } }));
  await run(bisList, {}, services({ gear: { bis: spec => Effect.sync(() => (specs.push(spec), { outcome: "ok" as const, rows })) } }));
  assert.deepEqual(specs, ["holy", undefined]);

  const many = Array.from({ length: 130 }, (_, index) => bisRow(1, "priest", `slot ${index}`));
  const capped = answerOf(await run(bisList, {}, services(outcome("ok", many))));
  assert.equal(capped.lists[0]?.items.length, 120);
  assert.equal(capped.truncated, true);
  const filtered = answerOf(await run(bisList, { class: "paladin" }, services(outcome("ok", [...many, ...rows]))));
  assert.equal(filtered.lists[0]?.items.length, 1);
  assert.equal(filtered.truncated, false);

  assert.deepEqual(refusalOf(await run(bisList, { class: "mage" }, services(outcome("ok", rows)))), { error: GEAR_MESSAGES.not_approved });

  const refused = ["not_authorized", "missing_main", "invalid", "not_found", "not_approved", "missing_raid", "raid_not_current", "raid_open", "addon_booked", "target_not_eligible", "target_archived", "already_recorded"] as const;

  for (const value of refused) assert.deepEqual(refusalOf(await run(bisList, {}, services(outcome(value, [])))), { error: GEAR_MESSAGES[value] }, value);
});

test("my_attendance totals every recorded status and lists the newest raids up to the limit", async () => {
  const limits: number[] = [];
  const raids = [{ raid: 4, title: "Onyx Karazhan", starts_at: "2026-12-10T01:00:00.000Z", status: "present", minutes: 120 }, { raid: 3, title: "Karazhan", starts_at: "2026-12-03T01:00:00.000Z", status: "late", minutes: null }];
  const attendance = { read: (limit: number) => Effect.sync(() => (limits.push(limit), { status: "ok" as const, raids, totals: [{ status: "present", n: 5 }, { status: "late", n: 2 }] })) };
  const read = answerOf(await run(myAttendance, { limit: 2 }, services({ attendance })));

  assert.deepEqual(limits, [2]);
  assert.deepEqual(read, { recorded: 7, totals: { present: 5, late: 2 }, raids, basis: "Attendance that an officer recorded. A raid with no row has no record yet." });
});

test("my_loot_incidents reads the newest 25 incidents about the caller with their Discord line and refuses denied reads", async () => {
  const limits: number[] = [];
  const read = answerOf(await run(myLootIncidents, {}, services({ incidents: { read: limit => Effect.sync(() => (limits.push(limit), { status: "ok" as const, incidents: [INCIDENT] })) } })));

  assert.deepEqual(limits, [25]);

  assert.deepEqual(read.incidents, [{ id: 3, kind: "wrong_delivery", item: "Fixture Blade", from: "Garrick", to: "Rowan", summary: "Sent to the wrong raider.", recordedAt: "2026-12-11T00:00:00.000Z", resolution: null, resolvedAt: null, line: INCIDENT.line }]);
  assert.deepEqual(refusalOf(await run(myLootIncidents, {}, services({ incidents: { read: () => Effect.succeed({ status: "denied" as const }) } }))), notActive);
});

test("input that does not fit is refused before any read, and no direct caller can pass a key that the tool does not have", async () => {
  const long = (length: number) => "x".repeat(length);

  for (const input of [{}, { item: "   " }, { item: long(101) }, { item: "x", extra: 1 }, { item: 1 }]) await refuses(lootItem, input);

  for (const input of [{ ledger: "nonsense" }, { ledger: null }, { extra: 1 }]) await refuses(lootStandings, input);

  for (const input of [{ limit: 0 }, { limit: 21 }, { limit: 1.5 }, { member: "" }, { item: long(101) }, { limit: "5" }]) await refuses(lootHistory, input);

  for (const input of [{ limit: 31 }, { limit: 0 }, { member: CALLER }, []]) await refuses(myAttendance, input);

  for (const input of [{ section: "nope" }, { query: "" }, { query: long(121) }, { extra: 1 }]) await refuses(lootGuide, input);

  for (const input of [{ spec: long(41) }, { class: long(21) }, { spec: "  " }, { extra: 1 }]) await refuses(bisList, input);

  for (const input of [{ extra: 1 }, []]) {
    await refuses(myLoot, input);
    await refuses(prizedLootList, input);
    await refuses(myLootIncidents, input);
    await refuses(lootAddonDownloads, input);
  }

  const edge = answerOf(await run(lootHistory, { limit: 20 }, services({ book: { season: Effect.succeed(null) } })));
  assert.deepEqual(edge, noSeason, "the largest limit fits");
});

const WIRE_BOOK = { season: Effect.succeed(SEASON), lists: () => Effect.succeed(LISTS), memberByName: () => Effect.succeed(OTHER), awards: () => Effect.succeed([AWARD]) };

const WIRE_STANDING = { read: () => Effect.succeed({ status: "ok" as const, standing: MEMBER_STANDING }) };

test("a tool that needs arguments answers text that is not JSON, and arguments that do not fit, with its own short refusal", async () => {
  const answersInvalid = async <C extends ChatContract, E extends FailureOf<C> | Stop>(capability: Capability<C, LootServices | Operations, E>, message: string) => {
    for (const args of ["not json", "null", "[]", "5", '{"extra":1}', '{"limit":1e400}', '{"item":1,"ledger":"x","spec":1}']) assert.equal(await ask(capability, {}, args), JSON.stringify({ error: message }), `${capability.contract.name} ${args}`);
  };

  await answersInvalid(lootItem, "Give the item name.");
  await answersInvalid(lootStandings, "The ledger is ordinary, prized or offspec.");
  await answersInvalid(lootHistory, "Give a member name, an item name and a limit of 1 to 20, nothing, or scope guild with optional query, days (1 to 365) and limit (1 to 40).");
  await answersInvalid(bisList, "Give a spec and optionally a class, both as short words.");
});

test("a tool with optional arguments counts text that is not JSON, null and numbers that overflow as no arguments", async () => {
  const attendance = { read: () => Effect.succeed({ status: "ok" as const, raids: [], totals: [] }) };
  const plain = await ask(myAttendance, { attendance }, "{}");

  for (const args of ["not json", "null", '{"limit":1e400}', '{"__proto__":1}', "", " "]) assert.equal(await ask(myAttendance, { attendance }, args), plain, args);

  const guide = { sections: SECTIONS };
  const overview = await ask(lootGuide, { guide }, "{}");

  for (const args of ["not json", "null", '{"limit":1e400}', '{"__proto__":1}']) assert.equal(await ask(lootGuide, { guide }, args), overview, args);

  assert.equal(await ask(myAttendance, { attendance }, '{"limit":31}'), JSON.stringify({ error: "Give an optional limit from 1 to 30." }));
  assert.equal(await ask(myAttendance, { attendance }, "[]"), JSON.stringify({ error: "Give an optional limit from 1 to 30." }));
  assert.equal(await ask(lootGuide, { guide }, '{"section":"nope"}'), JSON.stringify({ error: "Give a valid section (raiders, loot-masters, officers, updates, privacy, faq) or a short query." }));
});

test("a tool without arguments ignores them, whatever they are", async () => {
  const mine = { standing: { read: () => Effect.succeed({ status: "ok" as const, standing: null }) } };
  const plain = await ask(myLoot, mine, "{}");

  for (const args of ["not json", "[]", '{"member":"x"}', "5", "", '{"__proto__":1}']) assert.equal(await ask(myLoot, mine, args), plain, args);

  assert.equal(plain, JSON.stringify({ season: null, message: "The loot season has not started." }));
});

test("the answers are the JSON text that the tools have always returned, key by key", async () => {
  assert.equal(await ask(myLoot, { standing: WIRE_STANDING }, "{}"), '{"season":"Season 1","qualified":true,"creditedRaids":8,"qualifiesAfterRaids":6,"ledgers":[{"ledger":"ordinary","credit":"+3/4","turn":1,"of":12},{"ledger":"prized","credit":"0","turn":4,"of":12}]}');

  assert.equal(await ask(lootStandings, { book: WIRE_BOOK }, '{"ledger":"ordinary"}'),
    '{"season":"Season 1","ledger":"ordinary","members":2,"you":{"position":2,"credit":"+1/4","turn":2,"wins":1,"qualified":false,"new":true},"rows":[{"position":1,"name":"Garrick","credit":"+1/4","turn":1,"wins":1,"qualified":true,"new":false},{"position":2,"name":"Rowan","credit":"+1/4","turn":2,"wins":1,"qualified":false,"new":true}],"note":"A higher credit wins a contested item; the earlier turn breaks an exact tie. A recruit (not qualified) comes after the qualified members on a prized item."}');

  assert.equal(await ask(lootHistory, { book: WIRE_BOOK }, '{"member":"Garrick","limit":1}'),
    `{"season":"Season 1","awards":[{"date":"2026-12-10T01:00:00.000Z","raid":"Onyx Karazhan","boss":"Moroes","item":"Fixture Blade","winner":"Garrick","kind":"prized","ledger":"prized","group":"qualified main","claimants":2,"creditChange":"-3/4","reason":"Highest credit.","entries":[{"name":"Garrick","claim":"main","credit":"+3/4","turn":2,"reason":"Highest credit."},{"name":"Rowan","claim":"offspec","credit":null,"turn":null,"reason":"Offspec loses."}]}],"note":"The newest first. A change is the credit change of the winner; null means nobody else claimed."}`);

  assert.equal(await ask(lootHistory, { book: { ...WIRE_BOOK, memberByName: () => Effect.succeed(null) } }, '{"member":"Nobody Atall"}'), JSON.stringify({ error: "No member on the loot lists has that name. Use a main character name or a display name." }));
  assert.equal(await ask(myLoot, { active: Effect.succeed(false) }, "{}"), JSON.stringify({ error: "This is for active members." }));
  assert.equal(await ask(bisList, { gear: { bis: () => Effect.succeed({ outcome: "not_authorized" as const, rows: [] }) } }, "{}"), JSON.stringify({ error: "Only raid ranks have a BiS list." }));
});

test("the chat tool and a direct call run the same handler and give the same answer", async () => {
  const parts: Parts = { book: WIRE_BOOK };
  const direct = answerOf(await run(lootStandings, { ledger: "ordinary" }, services(parts)));

  assert.deepEqual(JSON.parse(await ask(lootStandings, parts, '{"ledger":"ordinary"}')), JSON.parse(JSON.stringify(direct)));
});

test("a fault of a service rejects the call of the tool with its own error", async () => {
  const fault = new Error("synthetic read fault");
  const tool = chatTool(myLoot, services({ standing: { read: () => Effect.die(fault) } }));

  await assert.rejects(runFake(tool.run("{}")), error => error === fault);
});
