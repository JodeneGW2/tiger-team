import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { Temporal } from "@js-temporal/polyfill";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { MemberKeyStore } from "../src/stores/member-key-store.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { readAttendanceHistory } from "../src/agent-attendance-history.ts";
import type { HistoryQuery } from "../src/capabilities/raid-officer.ts";
import { raidOfficerTools } from "../src/agent-parity-raids.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-13T18:00:00.000Z";

const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1_000);

const outPath = process.env["PERF_OUT"];

const benchmark = Boolean(outPath);

const WARMUP_RUNS = benchmark ? 3 : 0;

const MEASURED_RUNS = benchmark ? 9 : 1;

const OFFICERS_CHANNEL_ID = "910000000000000001";

const DM_CHANNEL_ID = "910000000000000002";

const RAID_LEAD_ID = memberSnowflake(2);

const REGULAR_PLAYERS = 42;

const NO_RECORD_CANDIDATES = 8;

const ACTIVE_ALTS = 20;

const SOCIAL_MEMBERS = 6;

const DEPARTED_MEMBERS = 4;

const NO_MAIN_MEMBERS = 2;

const NO_SPEC_MEMBERS = 2;

const SMALL_PAST_RAIDS = 10;

const LARGE_PAST_RAIDS = 260;

const HISTORY_SCAN_NAMES = 120;

const LARGE_ROSTER_ACTIVE_MEMBERS = 100;

const LARGE_ROSTER_SCAN_NAMES = 600;

const ROLES = ["tank", "healer", "melee", "ranged"] as const;

const CLASS_BY_ROLE = {
  tank: { className: "warrior", spec: "protection" },
  healer: { className: "priest", spec: "holy" },
  melee: { className: "rogue", spec: "combat" },
  ranged: { className: "mage", spec: "frost" },
} as const;

const UNUSED_FETCH: typeof fetch = () => Promise.reject(new Error("Offline benchmark must not call fetch"));

interface QuerySample {
  readonly kind: "first" | "all" | "run" | "batch";
  readonly sql: string;
  readonly rows: number;
  readonly d1Bytes: number;
}

interface DbMeter {
  dbCalls: number;
  rowsReturned: number;
  d1PayloadUtf8Bytes: number;
  live: number;
  peakConcurrentD1: number;
  sequentialWaves: number;
  readonly queries: QuerySample[];
}

interface ScenarioMetrics {
  readonly scale: string;
  readonly dbCalls: number;
  readonly sequentialWaves: number;
  readonly peakConcurrentD1: number;
  readonly rowsReturned: number;
  readonly d1PayloadUtf8Bytes: number;
  readonly inputUtf8Bytes: number;
  readonly outputUtf8Bytes: number;
  readonly approxOutputTokens: number;
  readonly warmupRuns: number;
  readonly measuredRuns: number;
  readonly medianMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly errors: number;
  readonly queries: readonly QuerySample[];
}

interface HistoryWorld {
  readonly label: "small" | "large";
  readonly pastRaids: number;
  readonly officialPastRaids: number;
  readonly d1: D1Database;
  readonly close: () => void;
  readonly latestRaid: { readonly id: number; readonly date: string };
  readonly upcomingRaid: { readonly id: number; readonly starts_at: string; readonly title: string; readonly instance: string };
}

interface RosterWorld {
  readonly label: "small_roster" | "large_roster";
  readonly activeCharacters: number;
  readonly expectedMappedLevels: number;
  readonly scanNames: number;
  readonly d1: D1Database;
  readonly close: () => void;
}

function memberSnowflake(index: number): string {
  return String(900_000_000_000_000_000n + BigInt(index));
}

function lettersCode(index: number, width: number): string {
  let value = index;
  let text = "";

  for (let step = 0; step < width; step += 1) {
    text = String.fromCharCode(97 + (value % 26)) + text;
    value = Math.floor(value / 26);
  }

  return text;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);

  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function createMeter(): DbMeter {
  return {
    dbCalls: 0,
    rowsReturned: 0,
    d1PayloadUtf8Bytes: 0,
    live: 0,
    peakConcurrentD1: 0,
    sequentialWaves: 0,
    queries: [],
  };
}

function compactSql(sql: string): string {
  return sql.replace(/\s+/gu, " ").trim().slice(0, 140);
}

const unwrappedStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

async function trackQuery<T>(
  meter: DbMeter,
  kind: QuerySample["kind"],
  sql: string,
  work: () => Promise<T>,
  measure: (value: T) => { readonly rows: number; readonly bytes: number },
): Promise<T> {
  if (meter.live === 0) meter.sequentialWaves += 1;

  meter.dbCalls += 1;
  meter.live += 1;
  meter.peakConcurrentD1 = Math.max(meter.peakConcurrentD1, meter.live);

  try {
    await Promise.resolve();
    const value = await work();
    const stats = measure(value);
    meter.rowsReturned += stats.rows;
    meter.d1PayloadUtf8Bytes += stats.bytes;
    meter.queries.push({ kind, sql: compactSql(sql), rows: stats.rows, d1Bytes: stats.bytes });

    return value;
  } finally {
    meter.live -= 1;
  }
}

function wrapStatement(inner: D1PreparedStatement, sql: string, meter: DbMeter): D1PreparedStatement {
  const wrapped: D1PreparedStatement = {
    bind: (...values) => wrapStatement(inner.bind(...values), sql, meter),
    run: () => trackQuery(meter, "run", sql, () => inner.run(), result => ({
      rows: result.results?.length ?? 0,
      bytes: result.results === undefined ? 0 : utf8Bytes(JSON.stringify(result.results)),
    })),
    first: <T extends object>() => trackQuery(meter, "first", sql, () => inner.first<T>(), row => ({
      rows: row === null ? 0 : 1,
      bytes: row === null ? 0 : utf8Bytes(JSON.stringify(row)),
    })),
    all: <T extends object>() => trackQuery(meter, "all", sql, () => inner.all<T>(), result => ({
      rows: result.results.length,
      bytes: utf8Bytes(JSON.stringify(result.results)),
    })),
  };

  unwrappedStatements.set(wrapped, inner);

  return wrapped;
}

function meterDatabase(db: D1Database, meter: DbMeter): D1Database {
  const batch = db.batch?.bind(db);
  const prepare: D1Database["prepare"] = query => wrapStatement(db.prepare(query), query, meter);

  if (batch === undefined) return { prepare };

  return {
    prepare,
    batch: statements => trackQuery(
      meter,
      "batch",
      `BATCH(${statements.length})`,
      () => batch(statements.map(statement => unwrappedStatements.get(statement) ?? statement)),
      results => {
        let rows = 0;
        let bytes = 0;

        for (const result of results) {
          if (result.results !== undefined) {
            rows += result.results.length;
            bytes += utf8Bytes(JSON.stringify(result.results));
          }
        }

        return { rows, bytes };
      },
    ),
  };
}

function buildOfflineEnv(db: D1Database): WithDb<RequestEnv> {
  return {
    DB: db,
    AI: { run: () => Promise.reject(new Error("Offline benchmark must not call AI")) },
    AI_GATEWAY_NAME: "benchmark",
    DISCORD_APPLICATION_ID: "920000000000000001",
    DISCORD_GUILD_ID: "920000000000000002",
    DISCORD_BOT_TOKEN: "benchmark-unused",
    FORM_SECRET: "benchmark-unused",
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL_ID,
    AH_FILES: new MemoryAuctionBucket(),
  };
}

async function raidAttendanceTool(db: D1Database, channelId: string): Promise<ReadOnlyTextTool> {
  const tool = (effectTools(buildOfflineEnv(db), raidOfficerTools(buildOfflineEnv(db), withDiscordGlobalLimit(UNUSED_FETCH, createDiscordGlobalLimit()), {
    requester: RAID_LEAD_ID,
    requestId: "attendance-bench",
    channelId,
    audience: channelId === OFFICERS_CHANNEL_ID ? "officers" : "public",
    now: NOW,
  }))).find(item => item.definition.function.name === "raid_attendance");

  assert.ok(tool, "raid_attendance tool must exist");

  return tool;
}

function seedRosterScan(
  database: ReturnType<typeof openMigratedDatabase>["database"],
  actorId: string,
  names: readonly string[],
  levels: readonly number[],
): void {
  const scanAt = NOW_SECONDS - 600;

  const payload = JSON.stringify({
    kind: "guild_roster",
    guild: "Tiger Team",
    count: names.length,
    names,
    levels,
  });

  database.prepare(`INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at)
    VALUES ('bench-dev', ?, 'bench-token-hash-0001', 'Bench PC', '2026-01-01T00:00:00.000Z')`).run(actorId);

  database.prepare(`INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at)
    VALUES ('bench-roster-1', 'bench-dev', 'bench-install', 1, 'guild_roster', ?, ?, 1, ?)`).run(scanAt, payload, NOW);

  database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('bench-roster-1', 'applied', ?)").run(NOW);
  database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'bench-roster-1')").run(scanAt);
}

function seedHistoryWorld(label: "small" | "large", pastRaids: number): HistoryWorld {
  const { database, d1 } = openMigratedDatabase();
  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?)");
  const insertCharacter = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const insertRaid = database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, held_until) VALUES (?, ?, ?, ?, ?, 40, ?, ?, NULL)");
  const insertSignup = database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, ?, ?, ?)");
  const insertAttendance = database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");

  const regularCharacters: { readonly memberId: string; readonly characterId: number }[] = [];
  const candidateCharacters: { readonly memberId: string; readonly characterId: number }[] = [];
  const scanNames: string[] = [];
  const scanLevels: number[] = [];
  let nextCharId = 1;
  let officialPastRaids = 0;
  let latestStartsAt = "";

  database.exec("BEGIN");

  try {
    database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')").run(DM_CHANNEL_ID, RAID_LEAD_ID);

    for (let index = 1; index <= REGULAR_PLAYERS; index += 1) {
      const id = memberSnowflake(index);
      const role = ROLES[(index - 1) % ROLES.length] ?? "melee";
      const profile = CLASS_BY_ROLE[role];

      const rankOf = () => {
        if (index === 1) return "gm";

        if (index <= 4) return "officer";

        if (index <= 38) return "raider";

        return index <= 40 ? "trial" : "reserve";
      };

      const rank = rankOf();
      const duties = index === 2 ? '["raid_lead"]' : "[]";
      const firstName = `Regular${lettersCode(index, 3)}`;
      const charId = nextCharId;
      nextCharId += 1;

      insertMember.run(id, `Raider ${lettersCode(index, 2).toUpperCase()}`, rank, duties, "2025-01-01T00:00:00.000Z", null);
      insertCharacter.run(charId, id, firstName, "Main", profile.className, profile.spec, role, 1, null);
      regularCharacters.push({ memberId: id, characterId: charId });
      scanNames.push(firstName);
      scanLevels.push(index === REGULAR_PLAYERS ? 0 : 60);

      if (index <= ACTIVE_ALTS) {
        const altName = `Altchar${lettersCode(index, 3)}`;
        const altId = nextCharId;
        nextCharId += 1;
        insertCharacter.run(altId, id, altName, "Alt", profile.className, profile.spec, role, 0, null);
        scanNames.push(altName);
        scanLevels.push(58);
      }
    }

    const candidateSignupPlan = ["in", "late", "in", "late", "tentative", "out", "none", "reserve"] as const;

    for (let offset = 0; offset < NO_RECORD_CANDIDATES; offset += 1) {
      const index = REGULAR_PLAYERS + 1 + offset;
      const id = memberSnowflake(index);
      const role = ROLES[offset % ROLES.length] ?? "melee";
      const profile = CLASS_BY_ROLE[role];
      const rank = offset < 4 ? "trial" : offset < 6 ? "raider" : "reserve";
      const firstName = `Fresh${lettersCode(offset, 3)}`;
      const charId = nextCharId;
      nextCharId += 1;

      insertMember.run(id, `Candidate ${lettersCode(offset, 2).toUpperCase()}`, rank, "[]", "2026-10-01T00:00:00.000Z", null);
      insertCharacter.run(charId, id, firstName, "Main", profile.className, profile.spec, role, 1, null);
      candidateCharacters.push({ memberId: id, characterId: charId });
      scanNames.push(firstName);
      scanLevels.push(60);
    }

    let cursor = REGULAR_PLAYERS + NO_RECORD_CANDIDATES + 1;

    for (let offset = 0; offset < SOCIAL_MEMBERS; offset += 1) {
      const id = memberSnowflake(cursor);
      const firstName = `Social${lettersCode(offset, 3)}`;
      const charId = nextCharId;
      cursor += 1;
      nextCharId += 1;
      insertMember.run(id, `Social ${offset}`, "member", "[]", "2025-05-01T00:00:00.000Z", null);
      insertCharacter.run(charId, id, firstName, "Main", "hunter", "marksman", "ranged", 1, null);
      scanNames.push(firstName);
      scanLevels.push(45);
    }

    for (let offset = 0; offset < DEPARTED_MEMBERS; offset += 1) {
      const id = memberSnowflake(cursor);
      const charId = nextCharId;
      cursor += 1;
      nextCharId += 1;
      insertMember.run(id, `Former ${offset}`, "raider", "[]", "2025-02-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z");
      insertCharacter.run(charId, id, `Former${lettersCode(offset, 3)}`, "Main", "warrior", "fury", "melee", 1, null);
    }

    for (let offset = 0; offset < NO_MAIN_MEMBERS; offset += 1) {
      const id = memberSnowflake(cursor);
      const charId = nextCharId;
      cursor += 1;
      nextCharId += 1;
      insertMember.run(id, `ArchivedMain ${offset}`, "raider", "[]", "2025-07-01T00:00:00.000Z", null);
      insertCharacter.run(charId, id, `Oldmain${lettersCode(offset, 3)}`, "Main", "mage", "fire", "ranged", 1, "2026-08-01T00:00:00.000Z");
    }

    for (let offset = 0; offset < NO_SPEC_MEMBERS; offset += 1) {
      const id = memberSnowflake(cursor);
      const firstName = `Unspec${lettersCode(offset, 3)}`;
      const charId = nextCharId;
      cursor += 1;
      nextCharId += 1;
      insertMember.run(id, `NoSpec ${offset}`, "raider", "[]", "2025-08-01T00:00:00.000Z", null);
      insertCharacter.run(charId, id, firstName, "Main", "druid", "", "healer", 1, null);
      scanNames.push(firstName);
      scanLevels.push(55);
    }

    let unlinkedIndex = 0;

    while (scanNames.length < HISTORY_SCAN_NAMES) {
      scanNames.push(`Guildie${lettersCode(unlinkedIndex, 3)}`);
      scanLevels.push(60);
      unlinkedIndex += 1;
    }

    seedRosterScan(database, RAID_LEAD_ID, scanNames, scanLevels);

    const latestRaidStartMs = Date.parse("2026-12-11T02:00:00.000Z");
    const dayStepMs = 3 * 86_400_000;

    for (let raidId = 1; raidId <= pastRaids; raidId += 1) {
      const startsMs = latestRaidStartMs - (pastRaids - raidId) * dayStepMs;
      const startsAt = new Date(startsMs).toISOString();
      const endsAt = new Date(startsMs + 7_200_000).toISOString();
      const signupAt = new Date(startsMs - 86_400_000).toISOString();
      const isOptional = raidId % 5 === 1 ? 1 : 0;

      if (isOptional === 0) officialPastRaids += 1;

      if (raidId === pastRaids) latestStartsAt = startsAt;

      insertRaid.run(raidId, startsAt, endsAt, "Naxxramas", `Raid Night ${raidId}`, isOptional, "done");

      const recordedRaid = raidId !== 2 && raidId !== 3;

      for (let slot = 0; slot < REGULAR_PLAYERS; slot += 1) {
        const entry = regularCharacters[(slot + raidId) % REGULAR_PLAYERS];

        if (entry === undefined) continue;

        if (!recordedRaid) {
          if (slot < 40) insertSignup.run(raidId, entry.memberId, entry.characterId, "in", signupAt);

          continue;
        }

        if (slot < 36) {
          insertSignup.run(raidId, entry.memberId, entry.characterId, "in", signupAt);
          const status = slot < 32 ? "present" : slot < 34 ? "late" : "left_early";

          const minutes = Match.value(status).pipe(
            Match.when("present", () => 120),
            Match.when("late", () => 15),
            Match.orElse(() => 90),
          );

          const source = slot % 2 === 0 ? "addon" : "officer";
          insertAttendance.run(raidId, entry.memberId, entry.characterId, status, minutes, RAID_LEAD_ID, endsAt, source);
        } else if (slot === 36) {
          insertSignup.run(raidId, entry.memberId, entry.characterId, "reserve", signupAt);
          insertAttendance.run(raidId, entry.memberId, entry.characterId, "present", 120, RAID_LEAD_ID, endsAt, "officer");
        } else if (slot === 37) {
          insertAttendance.run(raidId, entry.memberId, entry.characterId, "present", 120, RAID_LEAD_ID, endsAt, "addon");
        } else if (slot < 40) {
          insertSignup.run(raidId, entry.memberId, entry.characterId, "in", signupAt);
          insertAttendance.run(raidId, entry.memberId, entry.characterId, slot === 38 ? "no_show" : "excused", null, RAID_LEAD_ID, endsAt, "officer");
        } else {
          insertSignup.run(raidId, entry.memberId, entry.characterId, "in", signupAt);
        }
      }
    }

    const absenceRaids = [4, 5] as const;

    for (const candidateIndex of [0, 2] as const) {
      const candidate = candidateCharacters[candidateIndex];

      if (candidate === undefined) continue;

      for (const raidId of absenceRaids) {
        insertAttendance.run(raidId, candidate.memberId, candidate.characterId, raidId === 4 ? "excused" : "no_show", null, RAID_LEAD_ID, "2026-10-01T04:00:00.000Z", "officer");
      }
    }

    for (const candidateIndex of [1, 3] as const) {
      const candidate = candidateCharacters[candidateIndex];

      if (candidate === undefined) continue;

      insertSignup.run(2, candidate.memberId, candidate.characterId, "in", "2026-09-01T00:00:00.000Z");
    }

    database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (?, 'BenchLog001', 'manual', ?, ?)").run(pastRaids, RAID_LEAD_ID, NOW);

    const upcomingId = pastRaids + 1;
    const upcomingStartsAt = "2026-12-17T02:00:00.000Z";
    const upcomingEndsAt = "2026-12-17T04:00:00.000Z";
    insertRaid.run(upcomingId, upcomingStartsAt, upcomingEndsAt, "Naxxramas", "Upcoming Raid", 0, "planned");

    for (let slot = 0; slot < 32; slot += 1) {
      const entry = regularCharacters[slot];

      if (entry !== undefined) insertSignup.run(upcomingId, entry.memberId, entry.characterId, "in", NOW);
    }

    for (let offset = 0; offset < candidateCharacters.length; offset += 1) {
      const candidate = candidateCharacters[offset];
      const state = candidateSignupPlan[offset];

      if (candidate === undefined || state === undefined || state === "none") continue;

      insertSignup.run(upcomingId, candidate.memberId, candidate.characterId, state, NOW);
    }

    database.exec("COMMIT");

    const latestDate = Temporal.Instant.from(latestStartsAt).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();

    return {
      label,
      pastRaids,
      officialPastRaids,
      d1,
      close: () => database.close(),
      latestRaid: { id: pastRaids, date: latestDate },
      upcomingRaid: { id: upcomingId, starts_at: upcomingStartsAt, title: "Upcoming Raid", instance: "Naxxramas" },
    };
  } catch (error) {
    database.exec("ROLLBACK");
    database.close();
    throw error;
  }
}

function seedRosterWorld(
  label: "small_roster" | "large_roster",
  activeMembers: number,
  scanNamesCount: number,
): RosterWorld {
  const { database, d1 } = openMigratedDatabase();
  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2025-01-01T00:00:00.000Z')");
  const insertCharacter = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'warrior', 'arms', 'melee', ?)");
  const scanNames: string[] = [];
  const scanLevels: number[] = [];
  let charId = 1;
  let mapped = 0;

  database.exec("BEGIN");

  try {
    for (let index = 1; index <= activeMembers; index += 1) {
      const id = memberSnowflake(index);
      const rank = index === 1 ? "officer" : "raider";
      insertMember.run(id, `Member ${index}`, rank);

      for (let isMain = 1; isMain >= 0; isMain -= 1) {
        const name = `Roster${lettersCode(charId, 3)}`;
        const level = charId % 100 === 0 ? 0 : 60;
        insertCharacter.run(charId, id, name, "Name", isMain);
        scanNames.push(name);
        scanLevels.push(level);

        if (level > 0) mapped += 1;

        charId += 1;
      }
    }

    let extra = 0;

    while (scanNames.length < scanNamesCount) {
      scanNames.push(`Unlinked${lettersCode(extra, 3)}`);
      scanLevels.push(60);
      extra += 1;
    }

    seedRosterScan(database, memberSnowflake(1), scanNames, scanLevels);
    database.exec("COMMIT");

    return {
      label,
      activeCharacters: activeMembers * 2,
      expectedMappedLevels: mapped,
      scanNames: scanNamesCount,
      d1,
      close: () => database.close(),
    };
  } catch (error) {
    database.exec("ROLLBACK");
    database.close();
    throw error;
  }
}

interface ScenarioSpec {
  readonly key: string;
  readonly scale: string;
  readonly d1: D1Database;
  readonly inputText: string;
  readonly execute: (db: D1Database) => Promise<string>;
  readonly verify: (outputText: string) => void;
  readonly recordBreakdown?: boolean;
}

interface FieldSize {
  readonly field: string;
  readonly utf8Bytes: number;
}

function topLevelFieldBytes(jsonText: string): readonly FieldSize[] {
  const parsed = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(jsonText));
  const entries: FieldSize[] = [];

  for (const [field, value] of Object.entries(parsed)) {
    entries.push({ field, utf8Bytes: utf8Bytes(JSON.stringify({ [field]: value })) });
  }

  return entries.sort((left, right) => right.utf8Bytes - left.utf8Bytes);
}

async function measureAlternating(specs: readonly ScenarioSpec[]): Promise<{
  readonly results: Readonly<Record<string, ScenarioMetrics>>;
  readonly breakdowns: Readonly<Record<string, readonly FieldSize[]>>;
}> {
  const inspected = new Map<string, { readonly meter: DbMeter; readonly output: string }>();

  for (const spec of specs) {
    const meter = createMeter();
    const output = await spec.execute(meterDatabase(spec.d1, meter));
    spec.verify(output);
    assert.ok(meter.dbCalls >= 1, `${spec.key}: benchmark must hit D1`);
    assert.ok(meter.rowsReturned >= 1, `${spec.key}: benchmark must read rows`);
    inspected.set(spec.key, { meter, output });
  }

  for (let run = 0; run < WARMUP_RUNS; run += 1) {
    for (const spec of specs) {
      const warmed = await spec.execute(spec.d1);
      spec.verify(warmed);
    }
  }

  const timings = new Map<string, number[]>();
  const consumedBytes = new Map<string, number>();

  for (const spec of specs) {
    timings.set(spec.key, []);
    consumedBytes.set(spec.key, 0);
  }

  for (let run = 0; run < MEASURED_RUNS; run += 1) {
    for (const spec of specs) {
      const started = performance.now();
      const output = await spec.execute(spec.d1);
      const elapsed = performance.now() - started;
      timings.get(spec.key)?.push(elapsed);
      consumedBytes.set(spec.key, (consumedBytes.get(spec.key) ?? 0) + utf8Bytes(output));

      spec.verify(output);
    }
  }

  const results: Record<string, ScenarioMetrics> = {};
  const breakdowns: Record<string, readonly FieldSize[]> = {};

  for (const spec of specs) {
    const check = inspected.get(spec.key);
    const samplesMs = timings.get(spec.key) ?? [];
    const totalBytes = consumedBytes.get(spec.key) ?? 0;

    assert.ok(check, `${spec.key}: inspection sample must exist`);
    assert.ok(totalBytes > 0, `${spec.key}: output must be consumed`);

    const outputUtf8Bytes = utf8Bytes(check.output);

    results[spec.key] = {
      scale: spec.scale,
      dbCalls: check.meter.dbCalls,
      sequentialWaves: check.meter.sequentialWaves,
      peakConcurrentD1: check.meter.peakConcurrentD1,
      rowsReturned: check.meter.rowsReturned,
      d1PayloadUtf8Bytes: check.meter.d1PayloadUtf8Bytes,
      inputUtf8Bytes: utf8Bytes(spec.inputText),
      outputUtf8Bytes,
      approxOutputTokens: Math.ceil(outputUtf8Bytes / 4),
      warmupRuns: WARMUP_RUNS,
      measuredRuns: MEASURED_RUNS,
      medianMs: roundMs(medianOf(samplesMs)),
      minMs: roundMs(Math.min(...samplesMs)),
      maxMs: roundMs(Math.max(...samplesMs)),
      errors: 0,
      queries: check.meter.queries,
    };

    if (spec.recordBreakdown === true) breakdowns[spec.key] = topLevelFieldBytes(check.output);
  }

  return { results, breakdowns };
}

async function executeRosterLevels(db: D1Database): Promise<string> {
  const levels = await runEffect(db, Effect.flatMap(MemberKeyStore, store => store.readGuildRosterLevels()));
  const first = levels.values().next().value;

  return JSON.stringify({
    mappedCharacters: levels.size,
    observedAt: first?.observedAt ?? null,
  });
}

const historyOutputSchema = looseStruct({
  error: Schema.optional(Schema.Never),
  matches: Schema.Int,
  page: looseStruct({ offset: Schema.Int, returned: Schema.Int, nextOffset: Schema.NullOr(Schema.Int) }),
  members: Schema.Array(looseStruct({ name: Schema.String, attended: Schema.Int })),
  coverage: looseStruct({ raids: Schema.Int, withoutRecord: Schema.Int }),
});

const singleRaidOutputSchema = looseStruct({
  error: Schema.optional(Schema.Never),
  raid: looseStruct({ id: Schema.Int }),
  attendedCount: Schema.Int,
  attended: Schema.Array(looseStruct({ name: Schema.String })),
  notAttended: Schema.Array(looseStruct({ name: Schema.String })),
  confirmedNoRecord: Schema.Array(looseStruct({ name: Schema.String })),
  complete: Schema.Boolean,
});

const rosterLevelMapSchema = Schema.Struct({
  mappedCharacters: Schema.Int,
  observedAt: Schema.NullOr(Schema.String),
});

test("attendance performance baseline across history sizes, roster levels, and single-raid tool", async t => {
  const small = seedHistoryWorld("small", SMALL_PAST_RAIDS);
  const large = seedHistoryWorld("large", LARGE_PAST_RAIDS);
  const smallRoster = seedRosterWorld("small_roster", 30, HISTORY_SCAN_NAMES);
  const largeRoster = seedRosterWorld("large_roster", LARGE_ROSTER_ACTIVE_MEMBERS, LARGE_ROSTER_SCAN_NAMES);

  t.after(() => {
    small.close();
    large.close();
    smallRoster.close();
    largeRoster.close();
  });

  const toolDefinitionUtf8Bytes = utf8Bytes(JSON.stringify((await raidAttendanceTool(small.d1, OFFICERS_CHANNEL_ID)).definition));
  const specs: ScenarioSpec[] = [];

  for (const world of [small, large]) {
    const noRecordQuery: HistoryQuery = {
      from: undefined,
      to: undefined,
      role: undefined,
      minAttended: undefined,
      maxAttended: 0,
      forRaid: undefined,
      signup: undefined,
      offset: 0,
    };

    const fullPageQuery: HistoryQuery = {
      from: undefined,
      to: undefined,
      role: undefined,
      minAttended: undefined,
      maxAttended: undefined,
      forRaid: undefined,
      signup: undefined,
      offset: 0,
    };

    const filteredQuery: HistoryQuery = {
      from: undefined,
      to: undefined,
      role: "dps",
      minAttended: undefined,
      maxAttended: 0,
      forRaid: world.upcomingRaid,
      signup: ["in", "late", "none"],
      offset: 0,
    };

    const historyToolArgs = JSON.stringify({
      scope: "history",
      role: "dps",
      maxAttended: 0,
      forRaid: world.upcomingRaid.id,
      signup: ["in", "late", "none"],
    });

    const singleByIdArgs = JSON.stringify({ raid: world.latestRaid.id });
    const singleByDateArgs = JSON.stringify({ date: world.latestRaid.date });
    const activeRaidingTotal = REGULAR_PLAYERS + NO_RECORD_CANDIDATES + NO_MAIN_MEMBERS + NO_SPEC_MEMBERS;
    const zeroAttendedTotal = NO_RECORD_CANDIDATES + NO_MAIN_MEMBERS + NO_SPEC_MEMBERS;

    specs.push(
      {
        key: `readAttendanceHistory.no_record.${world.label}`,
        scale: `${world.label} (${world.pastRaids} raids)`,
        d1: world.d1,
        inputText: JSON.stringify(noRecordQuery),
        execute: async db => JSON.stringify(await runEffect(db, readAttendanceHistory(noRecordQuery, NOW))),
        verify: text => {
          const parsed = Schema.decodeUnknownSync(historyOutputSchema)(JSON.parse(text));
          assert.equal(parsed.matches, zeroAttendedTotal);
          assert.equal(parsed.members.length, zeroAttendedTotal);
          assert.equal(parsed.coverage.raids, world.officialPastRaids);
          assert.equal(parsed.coverage.withoutRecord, 2);
        },
        recordBreakdown: world.label === "large",
      },
      {
        key: `readAttendanceHistory.full_page.${world.label}`,
        scale: `${world.label} (${world.pastRaids} raids, 40/page)`,
        d1: world.d1,
        inputText: JSON.stringify(fullPageQuery),
        execute: async db => JSON.stringify(await runEffect(db, readAttendanceHistory(fullPageQuery, NOW))),
        verify: text => {
          const parsed = Schema.decodeUnknownSync(historyOutputSchema)(JSON.parse(text));
          assert.equal(parsed.matches, activeRaidingTotal);
          assert.equal(parsed.page.returned, 40);
          assert.equal(parsed.page.nextOffset, 40);
          assert.equal(parsed.coverage.raids, world.officialPastRaids);
        },
        recordBreakdown: world.label === "large",
      },
      {
        key: `readAttendanceHistory.forRaid_filtered.${world.label}`,
        scale: `${world.label} (${world.officialPastRaids} official)`,
        d1: world.d1,
        inputText: JSON.stringify(filteredQuery),
        execute: async db => JSON.stringify(await runEffect(db, readAttendanceHistory(filteredQuery, NOW))),
        verify: text => {
          const parsed = Schema.decodeUnknownSync(historyOutputSchema)(JSON.parse(text));
          assert.equal(parsed.matches, 3);
          assert.equal(parsed.members.length, 3);
          assert.equal(parsed.coverage.raids, world.officialPastRaids);
          assert.equal(parsed.coverage.withoutRecord, 2);
        },
      },
      {
        key: `tool.raid_attendance.history_no_record.${world.label}`,
        scale: `${world.label} (${world.pastRaids} raids)`,
        d1: world.d1,
        inputText: historyToolArgs,
        execute: async db => runPure((await raidAttendanceTool(db, OFFICERS_CHANNEL_ID)).run(historyToolArgs)),
        verify: text => {
          const parsed = Schema.decodeUnknownSync(historyOutputSchema)(JSON.parse(text));
          assert.equal(parsed.matches, 3);
          assert.equal(parsed.members.length, 3);
        },
        recordBreakdown: world.label === "large",
      },
      {
        key: `tool.raid_attendance.single_by_id.${world.label}`,
        scale: `${world.label} (${world.pastRaids} raids)`,
        d1: world.d1,
        inputText: singleByIdArgs,
        execute: async db => runPure((await raidAttendanceTool(db, OFFICERS_CHANNEL_ID)).run(singleByIdArgs)),
        verify: text => {
          const parsed = Schema.decodeUnknownSync(singleRaidOutputSchema)(JSON.parse(text));
          assert.equal(parsed.raid.id, world.latestRaid.id);
          assert.equal(parsed.attendedCount, 38);
          assert.equal(parsed.attended.length, 38);
          assert.equal(parsed.notAttended.length, 2);
          assert.equal(parsed.confirmedNoRecord.length, 2);
          assert.equal(parsed.complete, false);
        },
        recordBreakdown: world.label === "large",
      },
      {
        key: `tool.raid_attendance.single_by_date_dm.${world.label}`,
        scale: `${world.label} (${world.pastRaids} raids, DM)`,
        d1: world.d1,
        inputText: singleByDateArgs,
        execute: async db => runPure((await raidAttendanceTool(db, DM_CHANNEL_ID)).run(singleByDateArgs)),
        verify: text => {
          const parsed = Schema.decodeUnknownSync(singleRaidOutputSchema)(JSON.parse(text));
          assert.equal(parsed.raid.id, world.latestRaid.id);
          assert.equal(parsed.attendedCount, 38);
        },
      },
    );
  }

  specs.push({
    key: "readGuildRosterLevels.history_world",
    scale: "78 active chars / 120 scan names (history world)",
    d1: small.d1,
    inputText: "{}",
    execute: executeRosterLevels,
    verify: text => {
      const parsed = Schema.decodeUnknownSync(rosterLevelMapSchema)(JSON.parse(text));
      assert.equal(parsed.mappedCharacters, 77);
      assert.ok(parsed.observedAt !== null);
    },
  });

  for (const world of [smallRoster, largeRoster]) {
    specs.push({
      key: `readGuildRosterLevels.${world.label}`,
      scale: `${world.activeCharacters} active chars / ${world.scanNames} scan names`,
      d1: world.d1,
      inputText: "{}",
      execute: executeRosterLevels,
      verify: text => {
        const parsed = Schema.decodeUnknownSync(rosterLevelMapSchema)(JSON.parse(text));
        assert.equal(parsed.mappedCharacters, world.expectedMappedLevels);
        assert.ok(parsed.observedAt !== null);
      },
    });
  }

  const { results, breakdowns } = await measureAlternating(specs);

  for (const [name, result] of Object.entries(results)) {
    if (name.startsWith("tool.raid_attendance.single")) {
      assert.ok(result.dbCalls <= (name.includes("_dm.") ? 9 : 8), name + " repeats a database read");
      assert.ok(result.outputUtf8Bytes < 7_000, name + " exceeds the reply budget");
    }

    if (name.startsWith("readAttendanceHistory.")) {
      assert.ok(result.rowsReturned <= 140, name + " transfers too many rows");
      assert.ok(result.outputUtf8Bytes < 12_000, name + " exceeds the page budget");
    }
  }

  if (!benchmark) return;

  const summaryRows: Record<string, {
    readonly scale: string;
    readonly dbCalls: number;
    readonly waves: number;
    readonly peakD1: number;
    readonly rows: number;
    readonly d1Bytes: number;
    readonly inBytes: number;
    readonly outBytes: number;
    readonly medianMs: number;
    readonly rangeMs: string;
  }> = {};

  for (const [name, item] of Object.entries(results)) {
    summaryRows[name] = {
      scale: item.scale,
      dbCalls: item.dbCalls,
      waves: item.sequentialWaves,
      peakD1: item.peakConcurrentD1,
      rows: item.rowsReturned,
      d1Bytes: item.d1PayloadUtf8Bytes,
      inBytes: item.inputUtf8Bytes,
      outBytes: item.outputUtf8Bytes,
      medianMs: item.medianMs,
      rangeMs: `${item.minMs}-${item.maxMs}`,
    };
  }

  console.table(summaryRows);
  console.info(`raid_attendance tool definition UTF-8 bytes: ${toolDefinitionUtf8Bytes}`);



  if (outPath !== undefined && outPath !== "") {
    writeFileSync(outPath, JSON.stringify({
      now: NOW,
      warmupRuns: WARMUP_RUNS,
      measuredRuns: MEASURED_RUNS,
      toolDefinitionUtf8Bytes,
      results,
      breakdowns,
    }, null, 2));
  }
});
