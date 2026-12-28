import assert from "node:assert/strict";
import { ProfessionStore } from "../src/stores/profession-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import type { ProfessionReport } from "../src/stores/profession-store.ts";
import { COVERAGE_MINIMUM, type PlanChoices, PRIMARY_PROFESSIONS, SECONDARY_PROFESSIONS } from "../src/stores/profession-policy.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { guildProfessionTool, runGuildProfessions } from "../src/agent-professions.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput } from "../src/capabilities/contract.ts";
import {
  GUILD_PROFESSIONS_BASIS,
  GUILD_PROFESSIONS_DENIED_MESSAGE,
  GUILD_PROFESSIONS_INVALID_MESSAGE,
  GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE,
  GuildProfessionsAccess,
  GuildProfessionsEvidenceUnavailable,
  guildProfessions,
  guildProfessionsContract,
  projectGuildProfessionsOutput,
  projectGuildProfessionsTool,
  type GuildProfessionsReader,
  type GuildProfessionsReply,
} from "../src/capabilities/professions.ts";
import type { CommandInput } from "../src/command-context.ts";
import { handleProfessionsCommand, reportText, type ProfessionsEnv } from "../src/professions.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, type WithDb, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";
import { boundTool } from "./bound-tools.ts";

const NOW = "2026-12-16T18:00:00.000Z";

const JOINED = "2026-01-01T00:00:00.000Z";

const GM = "420000000000000001";

const OFFICER = "420000000000000002";

const RAID_LEAD = "420000000000000003";

const RAIDER_A = "420000000000000004";

const RAIDER_B = "420000000000000005";

const RAIDER_C = "420000000000000006";

const STALE_LEAD = "420000000000000007";

const FORMER_OFFICER = "420000000000000008";

const FORMER_GM = "420000000000000009";

const FORMER_LEAD = "420000000000000010";

const TRIAL = "420000000000000011";

const RESERVE = "420000000000000012";

const SOCIAL = "420000000000000013";

const FOUNDING = "420000000000000014";

const UNKNOWN = "420000000000000099";

const gapSchema = Schema.Struct({
  name: Schema.String,
  display_name: Schema.String,
  isMain: Schema.Boolean,
});

const countSchema = Schema.Struct({
  code: Schema.String,
  label: Schema.String,
  slot: Schema.Literals(["primary", "secondary"]),
  mains: Schema.Int,
  characters: Schema.Int,
});

const decodeWireReply = Schema.decodeUnknownSync(Schema.Struct({
  basis: Schema.String,
  coverageMinimumMains: Schema.Int,
  plannedCharacters: Schema.Int,
  plannedMains: Schema.Int,
  undecidedCharacters: Schema.Int,
  flexibleCharacters: Schema.Int,
  mainsWithoutPlan: Schema.Int,
  missingMainPlans: Schema.Array(gapSchema),
  undecidedPlans: Schema.Array(gapSchema),
  counts: Schema.Array(countSchema),
  shortages: Schema.Array(countSchema),
}), strictFields);

const decodeDiscordReply = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({ parse: Schema.Array(Schema.Never) }),
  }),
}), strictFields);

const decodeToolApi = Schema.decodeUnknownSync(Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
}), strictFields);

interface DbHooks {
  readonly onPrepare?: (query: string, count: number) => void;
  readonly onRead?: (query: string, count: number) => Promise<void> | void;
  readonly onReportRead?: (query: string, count: number) => Promise<void> | void;
}

function wrapDb(base: D1Database, hooks: DbHooks = {}) {
  let prepares = 0;
  let reads = 0;
  let reportReads = 0;

  const isReportQuery = (query: string) => /\bprofession_plans\b/iu.test(query);

  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values: D1Value[]) => wrapStatement(query, stmt.bind(...values)),
    run: (): Promise<D1Result> => stmt.run(),
    first: async <T extends object>() => {
      reads += 1;
      await hooks.onRead?.(query, reads);

      return stmt.first<T>();
    },
    all: async <T extends object>() => {
      reads += 1;
      await hooks.onRead?.(query, reads);

      if (isReportQuery(query)) {
        reportReads += 1;
        await hooks.onReportRead?.(query, reportReads);
      }

      return stmt.all<T>();
    },
  });

  const db: D1Database = {
    prepare: query => {
      prepares += 1;
      hooks.onPrepare?.(query, prepares);

      return wrapStatement(query, base.prepare(query));
    },
  };

  return {
    db,
    prepares: () => prepares,
    reads: () => reads,
    reportReads: () => reportReads,
  };
}

function fakeDbReturning(rows: readonly object[]): D1Database {
  const stmt: D1PreparedStatement = {
    bind: () => stmt,
    run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
    first: async () => null,
    all: async <T extends object>() => ({
      // SAFETY: test fixture supplies explicit malformed rows to verify core row validation.
      results: [...rows] as T[],
    }),
  };

  return { prepare: () => stmt };
}

function makeCommand(actorId: string): CommandInput {
  return {
    id: "720000000000000001",
    actorId,
    token: "t",
    channelId: null,
    name: "professions",
    path: ["professions", "report"],
    values: new Map(),
    users: {},
  };
}

function makeEnv(db: D1Database): WithDb<ProfessionsEnv> {
  return {
    DB: db,
    JOBS: { async send() { return undefined; } },
    DISCORD_BOT_TOKEN: "token",
    FORM_SECRET: "",
  };
}

function emptyReport(): ProfessionReport {
  const counts = [
    ...PRIMARY_PROFESSIONS.map(option => ({ code: option.code, label: option.label, slot: "primary" as const, mains: 0, characters: 0 })),
    ...SECONDARY_PROFESSIONS.map(option => ({ code: option.code, label: option.label, slot: "secondary" as const, mains: 0, characters: 0 })),
  ];

  return {
    plannedCharacters: 0,
    plannedMains: 0,
    undecidedCharacters: 0,
    flexibleCharacters: 0,
    mainsWithoutPlan: 0,
    missingMainPlans: [],
    undecidedPlans: [],
    counts,
    shortages: counts.filter(entry => ["alchemy", "blacksmithing", "herbalism", "leatherworking", "tailoring", "cooking"].includes(entry.code)),
  };
}

interface RawReportRow {
  readonly authorized: number;
  readonly kind: string;
  readonly character_id: number | null;
  readonly first_name: string | null;
  readonly last_name: string | null;
  readonly display_name: string | null;
  readonly is_main: number | null;
  readonly profession: string | null;
  readonly slot: string | null;
  readonly planned: number | null;
  readonly mains: number | null;
  readonly flexible: number | null;
  readonly characters: number | null;
}

function baseTotalRow(overrides: Partial<RawReportRow> = {}): RawReportRow {
  return {
    authorized: 1,
    kind: "total",
    character_id: null,
    first_name: null,
    last_name: null,
    display_name: null,
    is_main: null,
    profession: null,
    slot: null,
    planned: 1,
    mains: 1,
    flexible: 0,
    characters: null,
    ...overrides,
  };
}

function baseGapRow(kind: "missing" | "undecided", overrides: Partial<RawReportRow> = {}): RawReportRow {
  return {
    authorized: 1,
    kind,
    character_id: 10,
    first_name: "Alder",
    last_name: "Stone",
    display_name: "Alder",
    is_main: 1,
    profession: null,
    slot: null,
    planned: null,
    mains: null,
    flexible: null,
    characters: null,
    ...overrides,
  };
}

function baseCountRow(overrides: Partial<RawReportRow> = {}): RawReportRow {
  return {
    authorized: 1,
    kind: "count",
    character_id: null,
    first_name: null,
    last_name: null,
    display_name: null,
    is_main: null,
    profession: "alchemy",
    slot: "primary",
    planned: null,
    mains: 1,
    flexible: null,
    characters: 1,
    ...overrides,
  };
}

function seedWorld() {
  const { database, d1 } = openMigratedDatabase();
  const addMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?)");

  addMember.run(GM, "Guild Master", "gm", "[]", JOINED, null);
  addMember.run(OFFICER, "Duty Officer", "officer", "[]", JOINED, null);
  addMember.run(RAID_LEAD, "Lead Officer", "officer", '["raid_lead"]', JOINED, null);
  addMember.run(RAIDER_A, "birch alias", "raider", "[]", JOINED, null);
  addMember.run(RAIDER_B, "Alder Alias", "raider", "[]", JOINED, null);
  addMember.run(RAIDER_C, "Alder Alias", "raider", "[]", JOINED, null);
  addMember.run(STALE_LEAD, "Stale Lead", "raider", '["raid_lead"]', JOINED, null);
  addMember.run(FORMER_OFFICER, "Former Officer", "officer", "[]", JOINED, "2026-06-01T00:00:00.000Z");
  addMember.run(FORMER_GM, "Former GM", "gm", "[]", JOINED, "2026-06-01T00:00:00.000Z");
  addMember.run(FORMER_LEAD, "Former Lead", "officer", '["raid_lead"]', JOINED, "2026-06-01T00:00:00.000Z");
  addMember.run(TRIAL, "Cedar Alias", "trial", "[]", JOINED, null);
  addMember.run(RESERVE, "Reserve Alias", "reserve", "[]", JOINED, null);
  addMember.run(SOCIAL, "Social Alias", "member", "[]", JOINED, null);
  addMember.run(FOUNDING, "Founding Alias", "founding", "[]", JOINED, null);

  const addCharacter = database.prepare(
    "INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, 'mage', 'frost', 'ranged', ?, ?)",
  );

  addCharacter.run(1, RAIDER_A, "Birch", "One", 1, null);
  addCharacter.run(2, RAIDER_A, "BirchAlt", "Hidden", 0, null);
  addCharacter.run(3, RAIDER_B, "zeta", "Low", 1, null);
  addCharacter.run(4, RAIDER_C, "Alpha", "High", 1, null);
  addCharacter.run(5, TRIAL, "Cedar", "", 1, null);
  addCharacter.run(6, SOCIAL, "Social", "Main", 1, null);
  addCharacter.run(7, FORMER_OFFICER, "Gone", "Main", 1, null);
  addCharacter.run(8, RESERVE, "Archived", "Main", 1, "2026-07-01T00:00:00.000Z");

  const data = {
    report: (actor: Parameters<typeof ProfessionStore.Service.report>[0]) => runTestEffect(d1, Effect.flatMap(ProfessionStore, store => store.report(actor))),
    save: (...args: Parameters<typeof ProfessionStore.Service.save>) => runTestEffect(d1, Effect.flatMap(ProfessionStore, store => store.save(...args))),
  };

  const savePlan = async (memberId: string, characterId: number, choices: PlanChoices) => {
    assert.equal(await data.save({ member_id: memberId }, { characterId, revision: 0, choices, now: NOW }), "created");
  };

  const snapshot = () => ({
    plans: database.prepare("SELECT character_id, status, flexible, revision, updated_at FROM profession_plans ORDER BY character_id").all(),
    entries: database.prepare("SELECT character_id, slot, profession FROM profession_plan_entries ORDER BY character_id, slot, profession").all(),
    forum: database.prepare("SELECT revision, published_revision FROM profession_forum").all(),
    jobs: database.prepare("SELECT id, state FROM jobs ORDER BY id").all(),
  });

  return { database, d1, data, savePlan, snapshot, close: () => database.close() };
}

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

test("guarded core report allows all active guild members including social, and denies departed and unknown callers in one query", async t => {
  const world = seedWorld();

  t.after(() => world.close());
  await world.savePlan(RAIDER_A, 1, { primary: ["alchemy"], secondary: [], status: "confirmed", flexible: false });

  for (const allowed of [GM, OFFICER, RAID_LEAD, RAIDER_A, STALE_LEAD, TRIAL, RESERVE, SOCIAL, FOUNDING]) {
    const wrapped = wrapDb(world.d1);
    const result = await runTestEffect(wrapped.db, Effect.flatMap(ProfessionStore, store => store.report({ member_id: allowed })));

    assert.equal(result.status, "ok", allowed);
    assert.equal(result.report.plannedCharacters, 1, allowed);
    assert.equal(wrapped.prepares(), 1, allowed);
    assert.equal(wrapped.reads(), 1, allowed);
  }

  for (const denied of [FORMER_OFFICER, FORMER_GM, FORMER_LEAD, UNKNOWN]) {
    const wrapped = wrapDb(world.d1);
    const result = await runTestEffect(wrapped.db, Effect.flatMap(ProfessionStore, store => store.report({ member_id: denied })));

    assert.deepEqual(result, { status: "denied" }, denied);
    assert.equal(wrapped.prepares(), 1, denied);
    assert.equal(wrapped.reads(), 1, denied);
  }

  for (const blank of ["", "   "]) {
    const wrapped = wrapDb(world.d1);

    await assert.rejects(runTestEffect(wrapped.db, Effect.flatMap(ProfessionStore, store => store.report({ member_id: blank }))), /empty/u);
    assert.equal(wrapped.prepares(), 0);
  }
});

test("guarded core report preserves empty state, ordering, shortages, and ignores unknown profession entries", async t => {
  const world = seedWorld();

  t.after(() => world.close());

  const initial = await world.data.report({ member_id: OFFICER });

  assert.equal(initial.status, "ok");
  assert.equal(initial.report.plannedCharacters, 0);
  assert.equal(initial.report.plannedMains, 0);
  assert.equal(initial.report.undecidedCharacters, 0);
  assert.equal(initial.report.flexibleCharacters, 0);
  assert.deepEqual(initial.report.missingMainPlans, [
    { name: "Alpha High", display_name: "Alder Alias", isMain: true },
    { name: "zeta Low", display_name: "Alder Alias", isMain: true },
    { name: "Birch One", display_name: "birch alias", isMain: true },
    { name: "Cedar ", display_name: "Cedar Alias", isMain: true },
  ]);
  assert.equal(initial.report.mainsWithoutPlan, 4);
  assert.deepEqual(initial.report.undecidedPlans, []);
  assert.equal(initial.report.counts.length, PRIMARY_PROFESSIONS.length + SECONDARY_PROFESSIONS.length);
  assert.equal(initial.report.counts.every(entry => entry.mains === 0 && entry.characters === 0), true);
  assert.deepEqual(initial.report.shortages.map(entry => `${entry.code}:${entry.mains}`), [
    "alchemy:0", "blacksmithing:0", "herbalism:0", "leatherworking:0", "tailoring:0", "cooking:0",
  ]);

  await world.savePlan(RAIDER_A, 1, { primary: ["alchemy", "herbalism"], secondary: ["cooking"], status: "confirmed", flexible: true });
  await world.savePlan(RAIDER_A, 2, { primary: ["alchemy", "undecided"], secondary: [], status: "tentative", flexible: false });
  await world.savePlan(RAIDER_C, 4, { primary: ["blacksmithing", "undecided"], secondary: ["cooking", "fishing"], status: "tentative", flexible: false });
  world.database.prepare("INSERT INTO profession_plan_entries (character_id, slot, profession) VALUES (1, 'primary', 'legacy_code')").run();

  const populated = await world.data.report({ member_id: GM });

  assert.equal(populated.status, "ok");
  assert.equal(populated.report.plannedCharacters, 3);
  assert.equal(populated.report.plannedMains, 2);
  assert.equal(populated.report.undecidedCharacters, 2);
  assert.equal(populated.report.flexibleCharacters, 1);
  assert.equal(populated.report.mainsWithoutPlan, 2);
  assert.deepEqual(populated.report.missingMainPlans, [
    { name: "zeta Low", display_name: "Alder Alias", isMain: true },
    { name: "Cedar ", display_name: "Cedar Alias", isMain: true },
  ]);
  assert.deepEqual(populated.report.undecidedPlans, [
    { name: "Alpha High", display_name: "Alder Alias", isMain: true },
    { name: "BirchAlt Hidden", display_name: "birch alias", isMain: false },
  ]);
  assert.equal(populated.report.counts.some(entry => entry.code === "undecided" || entry.code === "legacy_code"), false);
  assert.deepEqual(populated.report.counts.find(entry => entry.code === "alchemy"), {
    code: "alchemy", label: "Alchemy", slot: "primary", mains: 1, characters: 2,
  });
  assert.deepEqual(populated.report.counts.find(entry => entry.code === "cooking"), {
    code: "cooking", label: "Cooking", slot: "secondary", mains: 2, characters: 2,
  });
  assert.deepEqual(populated.report.shortages.map(entry => `${entry.code}:${entry.mains}`), [
    "alchemy:1", "blacksmithing:1", "herbalism:1", "leatherworking:0", "tailoring:0",
  ]);
});

test("guarded core report rejects malformed or inconsistent rows", async () => {
  const malformedCases: readonly (readonly [string, readonly object[], RegExp])[] = [
    ["unverified authorized flag", [baseTotalRow({ authorized: 0 })], /unverified/u],
    ["missing totals row", [baseCountRow()], /no totals/u],
    ["duplicate totals row", [baseTotalRow(), baseTotalRow()], /invalid totals/u],
    ["mains above planned", [baseTotalRow({ planned: 1, mains: 2 })], /invalid totals/u],
    ["flexible above planned", [baseTotalRow({ planned: 1, flexible: 2 })], /invalid totals/u],
    ["incomplete missing row", [baseTotalRow(), baseGapRow("missing", { display_name: null })], /incomplete missing/u],
    ["non-main missing row", [baseTotalRow(), baseGapRow("missing", { is_main: 0 })], /non-main missing/u],
    ["duplicate missing character", [baseTotalRow(), baseGapRow("missing"), baseGapRow("missing")], /duplicate or conflicting missing/u],
    ["conflicting missing and undecided", [baseTotalRow(), baseGapRow("missing", { character_id: 9 }), baseGapRow("undecided", { character_id: 9 })], /duplicate or conflicting undecided/u],
    ["incomplete undecided row", [baseTotalRow(), baseGapRow("undecided", { is_main: null })], /incomplete undecided/u],
    ["incomplete count row", [baseTotalRow(), baseCountRow({ profession: null })], /incomplete count/u],
    ["count mains above characters", [baseTotalRow(), baseCountRow({ mains: 2, characters: 1 })], /incomplete count/u],
    ["duplicate count row", [baseTotalRow(), baseCountRow(), baseCountRow()], /duplicate count/u],
    ["undecided exceeds planned", [baseTotalRow({ planned: 0, mains: 0 }), baseGapRow("undecided", { is_main: 0 })], /undecided rows exceeding/u],
    ["undecided mains exceed planned mains", [baseTotalRow({ planned: 1, mains: 0 }), baseGapRow("undecided", { is_main: 1 })], /undecided rows exceeding/u],
    ["count exceeds planned", [baseTotalRow({ planned: 1, mains: 1 }), baseCountRow({ mains: 1, characters: 2 })], /counts exceeding/u],
  ];

  for (const [label, rows, pattern] of malformedCases) {
    await assert.rejects(runTestEffect(fakeDbReturning(rows), Effect.flatMap(ProfessionStore, store => store.report({ member_id: OFFICER }))), pattern, label);
  }
});

test("mid-call departure is denied, slash report stays officer-only, and concurrent inserts cannot tear the report", async t => {
  const world = seedWorld();

  t.after(() => world.close());
  await world.savePlan(RAIDER_A, 1, { primary: ["alchemy"], secondary: ["cooking"], status: "confirmed", flexible: false });

  const demotedDb = wrapDb(world.d1, {
    onRead: () => {
      world.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
    },
  });

  const demotedChat = await boundTool(demotedDb.db, guildProfessionTool(OFFICER)).run("{}");

  assert.equal(demotedDb.reads(), 1);
  assert.equal(decodeWireReply(JSON.parse(demotedChat)).plannedCharacters, 1);

  const demotedDiscord = decodeDiscordReply(await (await runTestEffect(makeEnv(world.d1), handleProfessionsCommand(makeCommand(OFFICER), { env: makeEnv(world.d1), now: NOW })))?.json());
  assert.equal(demotedDiscord.data.content, "Only officers and the GM can use that.");

  world.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(OFFICER);

  const departedChatDb = wrapDb(world.d1, {
    onRead: () => {
      world.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);
    },
  });

  const departedChat = await boundTool(departedChatDb.db, guildProfessionTool(OFFICER)).run("{}");

  assert.equal(departedChatDb.reads(), 1);
  assert.deepEqual(JSON.parse(departedChat), { error: GUILD_PROFESSIONS_DENIED_MESSAGE });
  assert.equal(departedChat.includes("Alpha"), false);

  const departedDiscord = decodeDiscordReply(await (await runTestEffect(makeEnv(world.d1), handleProfessionsCommand(makeCommand(OFFICER), { env: makeEnv(world.d1), now: NOW })))?.json());

  assert.equal(departedDiscord.data.content, "Only officers and the GM can use that.");

  world.database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(OFFICER);

  const consistentDb = wrapDb(world.d1, {
    onPrepare: () => {
      world.database.prepare("INSERT INTO profession_plans (character_id, member_id, status, flexible, revision, updated_at, write_token) VALUES (3, ?, 'tentative', 1, 1, ?, 'race')").run(RAIDER_B, NOW);
      world.database.prepare("INSERT INTO profession_plan_entries (character_id, slot, profession) VALUES (3, 'primary', 'undecided')").run();
    },
  });

  const parsed = decodeWireReply(JSON.parse(await boundTool(consistentDb.db, guildProfessionTool(OFFICER)).run("{}")));

  assert.equal(consistentDb.reads(), 1);
  assert.equal(parsed.plannedCharacters, 2);
  assert.equal(parsed.plannedMains, 2);
  assert.equal(parsed.undecidedCharacters, 1);
  assert.equal(parsed.mainsWithoutPlan, 2);
  assert.equal(parsed.plannedMains + parsed.mainsWithoutPlan, 4);
  assert.equal(parsed.undecidedPlans.length, 1);
  assert.equal(parsed.missingMainPlans.length, 2);
});

test("guildProfessions Effect capability and all projections agree on loaded, empty, refused, privacy, and full coverage", async t => {
  const world = seedWorld();

  t.after(() => world.close());

  const invokeCapability = (read: GuildProfessionsReader) =>
    invoke(guildProfessions, {}, Context.make(GuildProfessionsAccess, { read }));

  assert.deepEqual(await invokeCapability(() => Effect.succeed({ status: "denied" })), {
    outcome: "refused",
    reason: "not_member",
    status: 403,
    message: GUILD_PROFESSIONS_DENIED_MESSAGE,
  });

  const failure = await invokeCapability(() =>
    Effect.fail(new GuildProfessionsEvidenceUnavailable({ message: GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE })),
  );

  assert.deepEqual(failure, { outcome: "unavailable_evidence", reason: "read", message: GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE });

  const emptyCap = await invokeCapability(() => Effect.succeed({ status: "ok", report: emptyReport() }));

  assert.equal(emptyCap.outcome, "empty");

  const emptyAdapter = await runTestEffect({ DB: world.d1 }, runGuildProfessions({ memberId: OFFICER }));

  assert.equal(emptyAdapter.kind, "empty");

  const fullCoverage: PlanChoices = { primary: ["alchemy", "herbalism"], secondary: ["cooking"], status: "confirmed", flexible: false };

  await world.savePlan(RAIDER_A, 1, fullCoverage);
  await world.savePlan(RAIDER_B, 3, fullCoverage);
  await world.savePlan(RAIDER_C, 4, { primary: ["blacksmithing", "tailoring"], secondary: [], status: "confirmed", flexible: false });
  await world.savePlan(TRIAL, 5, { primary: ["leatherworking", "blacksmithing"], secondary: [], status: "confirmed", flexible: false });
  world.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (9, ?, 'Officer', 'Main', 'priest', 'holy', 'healer', 1)").run(OFFICER);
  await world.savePlan(OFFICER, 9, { primary: ["tailoring", "leatherworking"], secondary: [], status: "confirmed", flexible: false });

  const before = world.snapshot();
  const loadedAdapter = await runTestEffect({ DB: world.d1 }, runGuildProfessions({ memberId: RAID_LEAD }));

  assert.equal(loadedAdapter.kind, "loaded");
  assert.deepEqual(loadedAdapter.decision.report.shortages, []);

  const chatRaw = await boundTool(world.d1, guildProfessionTool(RAID_LEAD)).run("{}");
  const chatParsed = decodeWireReply(JSON.parse(chatRaw));

  assert.deepEqual(chatParsed, projectGuildProfessionsOutput(loadedAdapter.decision));
  assert.equal(chatParsed.basis, GUILD_PROFESSIONS_BASIS);
  assert.equal(chatParsed.coverageMinimumMains, COVERAGE_MINIMUM);
  assert.doesNotMatch(chatRaw, /Birch|Alpha|Cedar|Officer Main|character_id|member_id/u);

  const discord = decodeDiscordReply(await (await runTestEffect(makeEnv(world.d1), handleProfessionsCommand(makeCommand(RAID_LEAD), { env: makeEnv(world.d1), now: NOW })))?.json());

  assert.equal(discord.data.content, reportText(loadedAdapter.decision.report));
  assert.match(discord.data.content, /Coverage: every target profession has 2 or more mains\./u);
  assert.doesNotMatch(discord.data.content, /Birch|Alpha|Cedar|Alder|Officer/u);
  assert.deepEqual(world.snapshot(), before);

  const leakedReply: GuildProfessionsReply & { readonly member_id: string } = {
    basis: GUILD_PROFESSIONS_BASIS,
    coverageMinimumMains: COVERAGE_MINIMUM,
    ...emptyReport(),
    member_id: OFFICER,
  };

  await assert.rejects(runPure(projectGuildProfessionsTool(() => Effect.promise(async () => leakedReply)).run("{}")));
});

test("schema parity with catalog and refusal precedence reject bad arguments before any database call", async t => {
  const world = seedWorld();

  t.after(() => world.close());

  const officerCatalog = agentToolDefinitions("officer").find(entry => entry.function.name === "guild_professions");
  const memberCatalog = agentToolDefinitions("member").find(entry => entry.function.name === "guild_professions");
  const tool = await boundTool(world.d1, guildProfessionTool(OFFICER));

  const expectedParameters = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {},
    additionalProperties: false,
  };

  const parameters = guildProfessionsContract.parameters;

  assert.ok(officerCatalog !== undefined);
  assert.deepEqual(memberCatalog, officerCatalog);
  assert.equal(JSON.stringify(parameters), JSON.stringify(expectedParameters));
  assert.equal(officerCatalog.function.name, tool.definition.function.name);
  assert.deepEqual(officerCatalog.function.parameters, tool.definition.function.parameters);
  assert.equal(JSON.stringify(officerCatalog.function.parameters), JSON.stringify(expectedParameters));
  assert.equal(officerCatalog.function.description.startsWith(tool.definition.function.description), true);

  for (const caller of [OFFICER, RAIDER_A, UNKNOWN]) {
    const wrapped = wrapDb(world.d1);

    for (const bad of ["", "{", "null", "[]", "123", '{"extra":1}', `{"memberId":"${RAIDER_A}"}`, '{"constructor":{}}', '{"prototype":{}}']) {
      assert.deepEqual(JSON.parse(await boundTool(wrapped.db, guildProfessionTool(caller)).run(bad)), {
        error: GUILD_PROFESSIONS_INVALID_MESSAGE,
      }, `${caller}:${bad}`);
    }

    assert.equal(wrapped.prepares(), 0, caller);
  }

  let readCalls = 0;

  const countingServices = Context.make(GuildProfessionsAccess, {
    read: () => Effect.sync(() => {
      readCalls += 1;

      return { status: "denied" as const };
    }),
  });

  const invalidInputs: readonly Schema.Json[] = [
    { extra: 1 },
    null,
    [],
    123,
    JSON.parse('{"__proto__":{"admin":true}}'),
    JSON.parse('{"constructor":{}}'),
    JSON.parse('{"prototype":{}}'),
    Object.assign(Object.create({ extra: 1 }), {}),
  ];

  const wrappedInvalid = wrapDb(world.d1);

  for (const bad of invalidInputs) {
    const fromRun = await run(guildProfessions, bad, countingServices);

    assert.ok(Result.isFailure(fromRun) && fromRun.failure instanceof InvalidInput);
    assert.equal(fromRun.failure.message, GUILD_PROFESSIONS_INVALID_MESSAGE);
    assert.equal(fromRun.failure.cause, undefined);

    const fromAdapter = await runTestEffect({ DB: wrappedInvalid.db }, runGuildProfessions({ memberId: OFFICER }, bad));

    assert.equal(fromAdapter.kind, "invalid");
    assert.equal(fromAdapter.error.message, GUILD_PROFESSIONS_INVALID_MESSAGE);
    assert.equal(fromAdapter.error.cause, undefined);

    await assert.rejects(
      invoke(guildProfessions, bad, countingServices),
      error => error instanceof InvalidInput && error.message === GUILD_PROFESSIONS_INVALID_MESSAGE && error.cause === undefined,
    );
  }

  assert.equal(readCalls, 0);
  assert.equal(wrappedInvalid.prepares(), 0);

  const nullProto: Schema.Json = Object.create(null);
  const fromNullProto = await run(guildProfessions, nullProto, countingServices);

  assert.ok(Result.isFailure(fromNullProto) && !(fromNullProto.failure instanceof InvalidInput));
  assert.equal(fromNullProto.failure.outcome, "refused");
  assert.equal(readCalls, 1);
});

test("faults stay distinct from denial and empty, hide raw error text, and propagate LeaseLost", async t => {
  const world = seedWorld();

  t.after(() => world.close());

  const secretFault = new Error("D1_ERROR: internal error SecretMemberName");
  const failOnRead = wrapDb(world.d1, { onRead: () => { throw secretFault; } });
  const failOutcome = await runTestEffect({ DB: failOnRead.db }, runGuildProfessions({ memberId: OFFICER }));

  assert.equal(failOutcome.kind, "unavailable_evidence");
  assert.equal(failOutcome.decision.reason, "read");
  assert.equal(failOutcome.decision.message, GUILD_PROFESSIONS_UNAVAILABLE_MESSAGE);
  assert.ok(failOutcome.cause instanceof D1Failed);
  assert.equal(failOutcome.cause.operation, "profession.report");
  assert.equal(failOutcome.cause.cause, secretFault);
  await assert.rejects(boundTool(failOnRead.db, guildProfessionTool(OFFICER)).run("{}"), error => error === secretFault);

  const discordFail = decodeDiscordReply(await (await runTestEffect(makeEnv(failOnRead.db), handleProfessionsCommand(makeCommand(OFFICER), { env: makeEnv(failOnRead.db), now: NOW })))?.json());

  assert.equal(discordFail.data.content, "The bot didn't get an answer. Try again in a minute.");
  assert.equal(discordFail.data.content.includes("SecretMemberName"), false);

  const failOnPrepare = wrapDb(world.d1, { onPrepare: () => { throw secretFault; } });
  const prepareOutcome = await runTestEffect({ DB: failOnPrepare.db }, runGuildProfessions({ memberId: OFFICER }));

  assert.equal(prepareOutcome.kind, "unavailable_evidence");

  const leaseErr = new LeaseLost("run closed");

  for (const hooks of [
    { onPrepare: () => { throw leaseErr; } },
    { onRead: () => { throw leaseErr; } },
  ]) {
    const leaseDb = wrapDb(world.d1, hooks);

    await assert.rejects(runTestEffect({ DB: leaseDb.db }, runGuildProfessions({ memberId: OFFICER })), error => error === leaseErr);
    await assert.rejects(boundTool(leaseDb.db, guildProfessionTool(OFFICER)).run("{}"), error => error === leaseErr);
    await assert.rejects(runTestEffect(makeEnv(leaseDb.db), handleProfessionsCommand(makeCommand(OFFICER), { env: makeEnv(leaseDb.db), now: NOW })), error => error === leaseErr);
  }

  await assert.rejects(runTestEffect({ DB: world.d1 }, runGuildProfessions({ memberId: " " })), /empty/u);

  const stack = quietStack();

  t.after(() => stack.close());
  const officer = fixtureId("member.m02");
  const member = fixtureId("member.m07");

  stack.database.prepare("UPDATE members SET rank = 'officer', duties = '[\"raid_lead\"]', left_at = NULL WHERE id = ?").run(officer);
  stack.database.prepare("UPDATE members SET display_name = 'HiddenGapAlias' WHERE id = ?").run(member);
  const channel = stack.sim.openDm(officer);
  const runId = stack.sim.say(channel, officer, "guild professions");

  await stack.hook(runId, channel, officer, "guild professions", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run("2026-12-16T19:00:00.000Z", runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: officer, guild: STACK_GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const invokeApi = async (db: D1Database, callId: string, args = "{}") => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/read/guild_professions", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: args }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: decodeToolApi(await response.json()) };
  };

  const okApi = await invokeApi(stack.env.DB, "ok");

  assert.equal(okApi.status, 200);
  assert.equal(okApi.body.isError, false);
  assert.equal(okApi.body.text.includes("HiddenGapAlias"), true);

  const faultApi = await invokeApi(wrapDb(stack.env.DB, { onReportRead: () => { throw secretFault; } }).db, "fault");

  assert.equal(faultApi.status, 200);
  assert.equal(faultApi.body.isError, true);
  assert.equal(faultApi.body.text.includes("SecretMemberName"), false);

  const leaseApi = await invokeApi(wrapDb(stack.env.DB, { onReportRead: () => { throw leaseErr; } }).db, "lease");

  assert.equal(leaseApi.status, 409);
  assert.match(leaseApi.body.text, /closed/u);

  const midDemoteDb = wrapDb(stack.env.DB, {
    onReportRead: () => {
      stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(officer);
    },
  });

  const midDemoteApi = await invokeApi(midDemoteDb.db, "demote");

  assert.equal(midDemoteDb.reportReads(), 1);
  assert.equal(midDemoteApi.status, 200);
  assert.equal(midDemoteApi.body.text.includes("HiddenGapAlias"), true);

  stack.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(officer);

  const midDepartDb = wrapDb(stack.env.DB, {
    onReportRead: () => {
      stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, officer);
    },
  });

  const midDepartApi = await invokeApi(midDepartDb.db, "depart");

  assert.equal(midDepartDb.reportReads(), 1);
  assert.deepEqual(JSON.parse(midDepartApi.body.text), { error: GUILD_PROFESSIONS_DENIED_MESSAGE });
  assert.equal(midDepartApi.body.text.includes("HiddenGapAlias"), false);

  stack.database.prepare("UPDATE members SET rank = 'raider', left_at = NULL WHERE id = ?").run(officer);

  const alreadyDemotedDb = wrapDb(stack.env.DB);
  const alreadyDemotedApi = await invokeApi(alreadyDemotedDb.db, "already-demoted");

  assert.equal(alreadyDemotedApi.status, 200);
  assert.equal(alreadyDemotedApi.body.text.includes("HiddenGapAlias"), true);
});

test("the agent avoids direct profession SQL and Discord uses the shared report action", () => {
  const agentSource = readSource("../src/agent-professions.ts");
  const discordSource = readSource("../src/professions.ts");

  assert.equal(/\bFROM\s+profession_plans\b/iu.test(agentSource), false);
  assert.equal(discordSource.includes(".report("), false);
});
