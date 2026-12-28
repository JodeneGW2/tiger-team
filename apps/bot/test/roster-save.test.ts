import { SEAT_ROLES } from "@tiger/core/seat-board";
import { collectTsFiles, stripComments } from "./source-files.ts";
import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseObject } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { D1Failed, tryD1 } from "../src/stores/d1.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, readRaid, readRosterProposal, swapRosterProposal } from "../src/domain/raid-commands.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import {
  CHANNEL_UNAVAILABLE_MESSAGE,
  INVALID_SEATS_MESSAGE,
  OFFICER_ONLY_MESSAGE,
  PROPOSAL_CHANGED_MESSAGE,
  ROSTER_SAVE_SOURCES,
  RosterSaveAccess,
  RosterSaveCommitUnknown,
  RosterSaveDenied,
  RosterSaveEvidenceUnavailable,
  RosterSaveInput,
  RosterSaveNotificationIncomplete,
  RosterSaveRequest,
  UPCOMING_RAID_MESSAGE,
  rosterSave,
  rosterSaveContract,
  RosterSavePayload,
  rosterSaveProposalId,
  type AuthorizedRosterSave,
  type RosterSaveBuildRequest,
  type RosterSaveBuildResult,
  type RosterSaveLineup,
  type RosterSavePlayer,
} from "../src/capabilities/roster-save.ts";
import type { EventActor } from "../src/events-access.ts";
import { prepareActivityRequest } from "../src/events-activity.ts";
import { RosterSeat, isSeatRole, type Seat } from "../src/capabilities/roster-seat.ts";
import { loadRosterSaveTarget, runRosterSave, type RosterSaveEnv, type RosterSaveActionRequest } from "../src/events-roster-save-action.ts";
import { rosterApi } from "../src/events-rosters.ts";
import { handleEventRequest, type EventAppEnv } from "../src/events.ts";
import { processRaidCommandJob, rosterProposalCard, runRaidCommandMaintenance } from "../src/raid-commands.ts";
import { draftSnapshot, type ExpectedDraftSnapshot } from "../src/stores/raid-store.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, runPrepared, runCapability as run } from "./run-effect.ts";

const NOW = "2026-11-10T18:00:00.000Z";

const LATER_BEFORE_EXPIRY = "2026-11-10T18:10:00.000Z";

const AFTER_EXPIRY = "2026-11-10T18:31:00.000Z";

const RAID_START = "2026-11-12T02:00:00.000Z";

const RAID_END = "2026-11-12T04:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const OFFICER = "400000000000000002";

const OFFICER_TWO = "400000000000000003";

const RAIDER = "400000000000000001";

const CHIEF_CHANNEL = "300000000000000002";

const OFFICERS_CHANNEL = "300000000000000001";

const OFFICER_ROLE = "600000000000000001";

const SESSION = "a".repeat(32);

const ACTIVITY_SESSION = "b".repeat(32);

const SECRET = "synthetic-roster-save-secret-over-32-characters";

const KEY = "roster-save-key-0001";

const REVISION = "f".repeat(64);

const DEFAULT_SEATS: readonly Seat[] = [
  { id: 1, group: 2, role: "tank" },
  { id: 2, group: null, role: "ranged" },
];

const DEFAULT_PLAYERS: readonly RosterSavePlayer[] = [
  { id: 1, name: "Juniper Reed", blocked: null },
  { id: 2, name: "Brook Vale", blocked: null },
  { id: 3, name: "Rowan Ash", blocked: "Away" },
];

const viewSchema = Schema.Struct({
  revision: Schema.String,
  source: Schema.String,
  needsProposal: Schema.Boolean,
  seats: Schema.Array(RosterSeat),
  players: Schema.Array(Schema.Struct({ id: Schema.Finite, name: Schema.String, blocked: Schema.NullOr(Schema.String) })),
});

const okSchema = Schema.Struct({ ok: Schema.Literal(true) });

const errorSchema = Schema.Struct({ error: Schema.String });

const countSchema = Schema.Struct({ n: Schema.Finite });

const jobRowSchema = Schema.Struct({
  id: Schema.String,
  job_key: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  payload: Schema.String,
});

interface QueueHooks {
  onSend?: ((id: string) => void) | undefined;
}

interface DbHooks {
  onBefore?: ((sql: string, values: readonly D1Value[], op: "first" | "all" | "run") => void | Promise<void>) | undefined;
  onAfter?: ((sql: string, values: readonly D1Value[], op: "first" | "all" | "run") => void) | undefined;
  onBatchBefore?: (() => void) | undefined;
  onBatchAfter?: (() => void) | undefined;
}

function wrapDb(inner: D1Database, hooks: DbHooks): D1Database {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

  const wrapStatement = (stmt: D1PreparedStatement, sql: string, values: readonly D1Value[]): D1PreparedStatement => {
    const wrapped: D1PreparedStatement = {
      bind: (...next) => wrapStatement(stmt.bind(...next), sql, next),
      first: async <T extends object>() => {
        await hooks.onBefore?.(sql, values, "first");
        const result = await stmt.first<T>();

        hooks.onAfter?.(sql, values, "first");

        return result;
      },
      all: async <T extends object>() => {
        await hooks.onBefore?.(sql, values, "all");
        const result = await stmt.all<T>();

        hooks.onAfter?.(sql, values, "all");

        return result;
      },
      run: async (): Promise<D1Result> => {
        await hooks.onBefore?.(sql, values, "run");
        const result = await stmt.run();

        hooks.onAfter?.(sql, values, "run");

        return result;
      },
    };

    originals.set(wrapped, stmt);

    return wrapped;
  };

  const innerBatch = inner.batch;

  if (innerBatch === undefined) {
    return { prepare: sql => wrapStatement(inner.prepare(sql), sql, []) };
  }

  return {
    prepare: sql => wrapStatement(inner.prepare(sql), sql, []),
    batch: async (statements: readonly D1PreparedStatement[]): Promise<readonly D1Result[]> => {
      hooks.onBatchBefore?.();
      const raw = statements.map(statement => originals.get(statement) ?? statement);
      const result = await innerBatch.call(inner, raw);

      hooks.onBatchAfter?.();

      return result;
    },
  };
}

function makeActor(overrides: Partial<EventActor> = {}): EventActor {
  return {
    memberId: OFFICER,
    displayName: "Officer One",
    roles: [OFFICER_ROLE],
    canManage: true,
    canManageRosters: true,
    isOwner: false,
    ...overrides,
  };
}

function makeInput(overrides: Partial<RosterSaveInput> = {}): RosterSaveInput {
  return {
    raidId: 1,
    idempotencyKey: KEY,
    revision: REVISION,
    seats: [...DEFAULT_SEATS],
    ...overrides,
  };
}

function createHarness() {
  const { database, d1 } = openMigratedDatabase();
  const dbHooks: DbHooks = {};
  const db = wrapDb(d1, dbHooks);
  const sent: string[] = [];
  const queueHooks: QueueHooks = {};
  const discordState = { officerRole: true };

  database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
      ('${RAIDER}', 'Raider One', 'raider', '[]', '${NOW}'),
      ('${OFFICER}', 'Officer One', 'officer', '[]', '${NOW}'),
      ('${OFFICER_TWO}', 'Officer Two', 'officer', '[]', '${NOW}');
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
      (1, '${RAIDER}', 'Juniper', 'Reed', 'druid', 'restoration', 'healer', 1),
      (2, '${OFFICER}', 'Brook', 'Vale', 'mage', 'frost', 'ranged', 1),
      (3, '${OFFICER_TWO}', 'Cedar', 'Moss', 'warrior', 'protection', 'tank', 1);
    INSERT INTO raids (id, title, instance, starts_at, ends_at, size, is_optional, status) VALUES
      (1, 'Amber Tower', 'Tower', '${RAID_START}', '${RAID_END}', 10, 0, 'planned'),
      (2, 'Cancelled Tower', 'Tower', '${RAID_START}', '${RAID_END}', 10, 0, 'cancelled'),
      (3, 'Past Tower', 'Tower', '2026-11-01T02:00:00.000Z', '2026-11-01T04:00:00.000Z', 10, 0, 'planned'),
      (4, 'Optional Tower', 'Tower', '${RAID_START}', '${RAID_END}', 20, 1, 'planned');
  `);

  const queue = {
    async send(message: { id: string }) {
      queueHooks.onSend?.(message.id);
      sent.push(message.id);
    },
  };

  const env: WithDb<EventAppEnv> = {
    DB: db,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: CHIEF_CHANNEL,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
    DISCORD_ACTIVITY_MODE: "ready",
    JOBS: queue,
    ASSETS: { async fetch() { return new Response("private"); } },
  };

  const transport: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith(`/members/${OFFICER}`) || path.endsWith(`/members/${OFFICER_TWO}`) || path.endsWith(`/members/${RAIDER}`)) {
      const id = path.split("/").at(-1) ?? "";
      const isOfficer = (id === OFFICER || id === OFFICER_TWO) && discordState.officerRole;

      return Response.json({ user: { id, username: "Member" }, pending: false, roles: isOfficer ? [OFFICER_ROLE] : [] });
    }

    if (path.endsWith(`/guilds/${GUILD}`)) {
      return Response.json({ owner_id: OFFICER });
    }

    throw new Error(`Unexpected Discord path: ${path}`);
  };

  async function loginWebsite(memberId: string) {
    database.prepare("DELETE FROM event_sessions").run();
    database.prepare("INSERT INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(
      await applicationDigest(SESSION),
      memberId,
      "2026-11-20T00:00:00.000Z",
    );
  }

  async function loginActivity(memberId: string) {
    database.prepare("DELETE FROM event_activity_sessions").run();
    database.prepare("INSERT INTO event_activity_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(
      await applicationDigest(ACTIVITY_SESSION),
      memberId,
      "2026-11-20T00:00:00.000Z",
    );
  }

  let currentEnv = env;

  async function requestWebsite(
    path: string,
    method = "GET",
    body?: Schema.Json,
    options: { readonly key?: string | null; readonly now?: string } = {},
  ): Promise<Response> {
    const headers = new Headers({
      Cookie: `tt_event_session=${SESSION}`,
      Origin: "https://tiger.test",
      "X-CSRF-Token": await applicationSignatures(SECRET).sign("csrf", `events:${SESSION}`),
    });

    if (options.key !== null) headers.set("Idempotency-Key", options.key ?? KEY);

    if (body !== undefined) headers.set("Content-Type", "application/json");
    const init: RequestInit = { method, headers };

    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await runEffect(currentEnv, handleEventRequest(new Request(`https://tiger.test${path}`, init), currentEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(options.now ?? NOW)));

    assert.ok(response !== null, `expected website response for ${method} ${path}`);

    return response;
  }

  async function requestActivity(
    path: string,
    method = "GET",
    body?: Schema.Json,
    options: { readonly key?: string | null; readonly now?: string } = {},
  ): Promise<Response> {
    const headers = new Headers({
      Authorization: `Bearer ${ACTIVITY_SESSION}`,
      Origin: `https://${BOT}.discordsays.com`,
      "X-CSRF-Token": await applicationSignatures(SECRET).sign("activity-csrf", ACTIVITY_SESSION),
    });

    if (options.key !== null) headers.set("Idempotency-Key", options.key ?? KEY);

    if (body !== undefined) headers.set("Content-Type", "application/json");
    const init: RequestInit = { method, headers };

    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await runPrepared(currentEnv, prepareActivityRequest(new Request(`https://tiger.test/activity${path}`, init), currentEnv, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(options.now ?? NOW)));

    assert.ok(response !== null, `expected Activity response for ${method} ${path}`);

    return response;
  }

  async function readView(raidId = 1, now = NOW) {
    const response = await runEffect(env, rosterApi(
      new Request(`https://tiger.test/events/api/rosters/${raidId}`, { method: "GET" }),
      env,
      withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
      makeActor(),
      now,
      "website",
      async () => undefined,
    ));

    assert.equal(response.status, 200);

    return Schema.decodeUnknownSync(viewSchema)(await response.json());
  }

  function readLineupFor(raidId: number, now: string): Effect.Effect<RosterSaveLineup, D1Failed> {
    return tryD1("roster-save-test.readLineup", async () => {
      const view = await readView(raidId, now);
      const row = database.prepare("SELECT id FROM raid_roster_proposals WHERE raid_id = ? AND status = 'draft' AND expires_at > ? ORDER BY created_at DESC LIMIT 1").get(raidId, now);
      const draftId = row === undefined ? null : Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(row).id;
      const proposal = draftId === null ? null : await runEffect(env, readRosterProposal(draftId));

      return { revision: view.revision, expectedDraft: proposal === null ? null : draftSnapshot(proposal), players: view.players };
    });
  }

  function proposalCount(): number {
    return Schema.decodeUnknownSync(countSchema)(database.prepare("SELECT count(*) AS n FROM raid_roster_proposals").get()).n;
  }

  function jobCount(): number {
    return Schema.decodeUnknownSync(countSchema)(database.prepare("SELECT count(*) AS n FROM jobs").get()).n;
  }

  function actionCount(): number {
    return Schema.decodeUnknownSync(countSchema)(database.prepare("SELECT count(*) AS n FROM raid_command_actions").get()).n;
  }

  function allJobs() {
    return Schema.decodeUnknownSync(Schema.Array(jobRowSchema))(database.prepare("SELECT id, job_key, kind, state, payload FROM jobs ORDER BY rowid").all());
  }

  return {
    database,
    db,
    d1,
    dbHooks,
    env,
    queue,
    setEnv: (next: WithDb<EventAppEnv>) => { currentEnv = next; },
    sent,
    queueHooks,
    discordState,
    transport,
    loginWebsite,
    loginActivity,
    requestWebsite,
    requestActivity,
    readView,
    readLineupFor,
    proposalCount,
    jobCount,
    actionCount,
    allJobs,
    close: () => database.close(),
  };
}

function saveRoster(
  h: ReturnType<typeof createHarness>,
  input: Pick<RosterSaveActionRequest, "idempotencyKey" | "revision" | "source" | "now"> & Partial<Pick<RosterSaveActionRequest, "actor" | "seats">>,
) {
  return runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(), raidId: 1, seats: [...DEFAULT_SEATS], ...input,
    readLineup: (raid, _day, at) => h.readLineupFor(raid.id, at),
  }));
}

function servicesOf(authorize: (request: { readonly raidId: number }) => Effect.Effect<AuthorizedRosterSave, RosterSaveDenied | RosterSaveEvidenceUnavailable>, now = NOW) {
  return Context.make(RosterSaveRequest, { source: "website" }).pipe(
    Context.add(RequestTime, { now }),
    Context.add(RosterSaveAccess, { authorize }),
  );
}

test("roster-save capability stays independent of bot adapters and keeps contract metadata and digest parity", async () => {
  const source = readFileSync(new URL("../src/capabilities/roster-save.ts", import.meta.url), "utf8");
  const specifiers = Array.from(source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gmu), match => match[1] ?? "");

  assert.ok(specifiers.length > 0);

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("..") || ((specifier.startsWith("../domain/") || specifier.startsWith("../stores/")) && !specifier.includes("/../")), `capability must not import outside capabilities/: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:") && !specifier.startsWith("node:") && !specifier.startsWith("@sentry/"), `runtime import disallowed: ${specifier}`);
  }

  assert.deepEqual(rosterSaveContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });

  const sampleSeats: readonly Schema.Json[] = [
    { id: 1, group: 1, role: "tank" },
    { id: 2, group: null, role: "ranged" },
    { id: 3, group: 8, role: "healer" },
    { id: 0, group: 1, role: "tank" },
    { id: 1, group: 0, role: "tank" },
    { id: 1, group: 9, role: "tank" },
    { id: 1, group: 1, role: "dps" },
    { id: 1, group: 1, role: "tank", extra: true },
  ];

  assert.deepEqual(sampleSeats.map(candidate => Option.isSome(Schema.decodeUnknownOption(RosterSeat, strictFields)(candidate))), [
    true, true, true, false, false, false, false, false,
  ]);

  assert.equal(await rosterSaveProposalId(OFFICER, 1, KEY, REVISION, [
    { role: "tank", group: 2, id: 1 },
    { role: "ranged", id: 2, group: null },
  ]), "rp194dc4e8179c7dbe983b6729");
});

test("rosterSave enforces ordering, guild-time localDate, seat mapping, owner refusals, and existing owner proposal id", async () => {
  const captured: RosterSaveBuildRequest[] = [];
  let prepareCalls = 0;
  let saveCalls = 0;
  let notifyCalls = 0;

  const makeServices = (overrides: {
    readonly actor?: AuthorizedRosterSave["actor"];
    readonly raid?: AuthorizedRosterSave["raid"];
    readonly channelId?: string;
    readonly revision?: string;
    readonly expectedDraft?: ExpectedDraftSnapshot | null;
    readonly players?: readonly RosterSavePlayer[];
    readonly buildResult?: RosterSaveBuildResult;
    readonly now?: string;
  } = {}) => servicesOf(() => Effect.succeed({
    actor: overrides.actor ?? { memberId: OFFICER, canManageRosters: true },
    raid: overrides.raid ?? { id: 1, status: "planned", starts_at: RAID_START },
    prepare: () => {
      prepareCalls += 1;

      return Effect.succeed({
        channelId: overrides.channelId ?? CHIEF_CHANNEL,
        revision: overrides.revision ?? REVISION,
        expectedDraft: overrides.expectedDraft ?? null,
        players: overrides.players ?? DEFAULT_PLAYERS,
        save: request => {
          saveCalls += 1;
          captured.push(request);

          return Effect.succeed(overrides.buildResult ?? {
            kind: "created",
            proposal: { id: request.proposalId, raid_id: 1 },
            notify: () => {
              notifyCalls += 1;

              return Effect.succeed({ jobId: `raid-command:roster-proposal:${request.proposalId}`, notification: "queued" });
            },
          });
        },
      });
    },
  }), overrides.now ?? NOW);

  const deniedActor = await run(rosterSave, makeInput(), makeServices({ actor: { memberId: OFFICER, canManageRosters: false } }));

  assert.ok(Result.isFailure(deniedActor) && !(deniedActor.failure instanceof InvalidInput) && deniedActor.failure.outcome === "refused");
  assert.deepEqual(deniedActor.failure, { outcome: "refused", raidId: 1, source: "website", reason: "not_allowed", status: 403, message: OFFICER_ONLY_MESSAGE });

  for (const raid of [
    { id: 1, status: "cancelled" as const, starts_at: RAID_START },
    { id: 1, status: "done" as const, starts_at: RAID_START },
    { id: 1, status: "live" as const, starts_at: RAID_START },
    { id: 1, status: "planned" as const, starts_at: NOW },
    { id: 1, status: "planned" as const, starts_at: "2026-11-01T00:00:00.000Z" },
  ]) {
    const missing = await run(rosterSave, makeInput(), makeServices({ raid }));

    assert.ok(Result.isFailure(missing) && !(missing.failure instanceof InvalidInput) && missing.failure.outcome === "refused");
    assert.equal(missing.failure.status, 404);
    assert.equal(missing.failure.message, UPCOMING_RAID_MESSAGE);
  }

  const reserveOnly = await run(rosterSave, makeInput({ seats: [{ id: 1, group: null, role: "healer" }] }), makeServices());

  assert.ok(Result.isFailure(reserveOnly) && !(reserveOnly.failure instanceof InvalidInput) && reserveOnly.failure.outcome === "refused");
  assert.equal(reserveOnly.failure.status, 400);
  assert.equal(reserveOnly.failure.message, "Place at least one player in a group.");

  assert.equal(prepareCalls, 0);

  const stale = await run(rosterSave, makeInput(), makeServices({ revision: "0".repeat(64), expectedDraft: { id: "rp-other", seats: [] } }));

  assert.ok(Result.isFailure(stale) && !(stale.failure instanceof InvalidInput) && stale.failure.outcome === "refused");
  assert.equal(stale.failure.status, 409);
  assert.equal(stale.failure.reason, "stale");

  const blocked = await run(rosterSave, makeInput({ seats: [{ id: 3, group: 1, role: "tank" }] }), makeServices());

  assert.ok(Result.isFailure(blocked) && !(blocked.failure instanceof InvalidInput) && blocked.failure.outcome === "refused");
  assert.equal(blocked.failure.status, 409);
  assert.equal(blocked.failure.message, "A selected player is unavailable. Check the lineup.");

  const unknownPlayer = await run(rosterSave, makeInput({ seats: [{ id: 99, group: 1, role: "tank" }] }), makeServices());

  assert.ok(Result.isFailure(unknownPlayer) && !(unknownPlayer.failure instanceof InvalidInput) && unknownPlayer.failure.outcome === "refused");
  assert.equal(unknownPlayer.failure.reason, "conflict");
  assert.equal(unknownPlayer.failure.status, 409);
  assert.equal(unknownPlayer.failure.message, "A selected player is unavailable. Check the lineup.");
  assert.equal(saveCalls, 0);

  const ownerCases: readonly { readonly outcome: RosterSaveBuildResult; readonly reason: string; readonly message: string }[] = [
    { outcome: { kind: "not_authorized" }, reason: "not_allowed", message: "The roster changed. Reload it before saving." },
    { outcome: { kind: "missing" }, reason: "not_found", message: "The roster changed. Reload it before saving." },
    { outcome: { kind: "cancelled" }, reason: "conflict", message: "The roster changed. Reload it before saving." },
    { outcome: { kind: "past" }, reason: "conflict", message: "The roster changed. Reload it before saving." },
    { outcome: { kind: "invalid", reason: "Group 1 has 6 mains." }, reason: "invalid", message: "Group 1 has 6 mains." },
    { outcome: { kind: "invalid" }, reason: "invalid", message: "The roster changed. Reload it before saving." },
  ];

  for (const item of ownerCases) {
    const failed = await run(rosterSave, makeInput(), makeServices({ buildResult: item.outcome }));

    assert.ok(Result.isFailure(failed) && !(failed.failure instanceof InvalidInput) && failed.failure.outcome === "refused");
    assert.equal(failed.failure.status, 409);
    assert.equal(failed.failure.reason, item.reason);
    assert.equal(failed.failure.message, item.message);
  }

  assert.equal(notifyCalls, 0);

  const reusedSlashId = "rp1000000000001";

  const reused = await run(rosterSave, makeInput(), makeServices({
    buildResult: {
      kind: "existing",
      proposal: { id: reusedSlashId, raid_id: 1 },
      notify: () => Effect.succeed({ jobId: `raid-command:roster-proposal:${reusedSlashId}`, notification: "already_queued" }),
    },
  }));

  assert.equal(Result.isSuccess(reused), true);

  if (Result.isSuccess(reused)) {
    assert.equal(reused.success.outcome, "already_saved");
    assert.equal(reused.success.proposalId, reusedSlashId);
    assert.equal(reused.success.jobId, `raid-command:roster-proposal:${reusedSlashId}`);
    assert.equal(reused.success.notification, "already_queued");
  }

  const last = captured.at(-1);

  assert.ok(last !== undefined);
  assert.equal(last.localDate, "2026-11-11");
  assert.equal(last.expiresAt, "2026-11-10T18:30:00.000Z");
  assert.deepEqual(last.seats, [
    { character: "Juniper Reed", role: "tank", group: 2, seat: "main" },
    { character: "Brook Vale", role: "ranged", group: null, seat: "reserve" },
  ]);
});

test("rosterSave dies on broken adapter invariants instead of masking them as refusals", async () => {
  const cases: readonly { readonly label: string; readonly now?: string; readonly authorize: () => AuthorizedRosterSave }[] = [
    {
      label: "empty memberId",
      authorize: () => ({ actor: { memberId: "  ", canManageRosters: true }, raid: { id: 1, status: "planned", starts_at: RAID_START }, prepare: () => Effect.die("unused") }),
    },
    {
      label: "mismatched raid id",
      authorize: () => ({ actor: { memberId: OFFICER, canManageRosters: true }, raid: { id: 2, status: "planned", starts_at: RAID_START }, prepare: () => Effect.die("unused") }),
    },
    {
      label: "invalid RequestTime",
      now: "not-a-timestamp",
      authorize: () => ({ actor: { memberId: OFFICER, canManageRosters: true }, raid: { id: 1, status: "planned", starts_at: RAID_START }, prepare: () => Effect.die("unused") }),
    },
    {
      label: "empty channelId",
      authorize: () => ({
        actor: { memberId: OFFICER, canManageRosters: true },
        raid: { id: 1, status: "planned", starts_at: RAID_START },
        prepare: () => Effect.succeed({ channelId: " ", revision: REVISION, expectedDraft: null, players: DEFAULT_PLAYERS, save: () => Effect.die("unused") }),
      }),
    },
    {
      label: "mismatched proposal raid_id",
      authorize: () => ({
        actor: { memberId: OFFICER, canManageRosters: true },
        raid: { id: 1, status: "planned", starts_at: RAID_START },
        prepare: () => Effect.succeed({
          channelId: CHIEF_CHANNEL,
          revision: REVISION,
          expectedDraft: null,
          players: DEFAULT_PLAYERS,
          save: () => Effect.succeed({ kind: "created", proposal: { id: "rp-abc", raid_id: 9 }, notify: () => Effect.die("unused") }),
        }),
      }),
    },
    {
      label: "empty jobId",
      authorize: () => ({
        actor: { memberId: OFFICER, canManageRosters: true },
        raid: { id: 1, status: "planned", starts_at: RAID_START },
        prepare: () => Effect.succeed({
          channelId: CHIEF_CHANNEL,
          revision: REVISION,
          expectedDraft: null,
          players: DEFAULT_PLAYERS,
          save: () => Effect.succeed({ kind: "created", proposal: { id: "rp-abc", raid_id: 1 }, notify: () => Effect.succeed({ jobId: "", notification: "queued" }) }),
        }),
      }),
    },
  ];

  for (const item of cases) {
    await assert.rejects(
      () => run(rosterSave, makeInput(), servicesOf(() => Effect.succeed(item.authorize()), item.now ?? NOW)),
      Error,
      item.label,
    );
  }
});

test("runRosterSave preserves pre-commit unavailable_evidence causes, channel fallback, and rethrows LeaseLost", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);

  const runDirect = (env: RosterSaveEnv = h.env, seats: readonly Seat[] = DEFAULT_SEATS, readLineup = (raid: { readonly id: number }, _d: string, at: string) => h.readLineupFor(raid.id, at)) =>
    runEffect(h.db, runRosterSave(env, {
      actor: makeActor(),
      raidId: 1,
      idempotencyKey: KEY,
      revision: view.revision,
      seats,
      source: "website",
      now: NOW,
      readLineup,
    }));

  const accessBoom = new Error("members lookup failed");

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM members") && sql.includes("rank IN")) throw accessBoom;
  };

  const accessFail = await runDirect();

  assert.equal(accessFail.kind, "unavailable_evidence");
  assert.equal(accessFail.decision.reason, "access");
  assert.ok(accessFail.cause instanceof D1Failed);
  assert.equal(accessFail.cause.operation, "membership.isServingOfficer");
  assert.equal(accessFail.cause.cause, accessBoom);

  h.dbHooks.onBefore = undefined;

  const raidBoom = new Error("raid lookup failed");

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raids")) throw raidBoom;
  };

  const raidFail = await runDirect();

  assert.equal(raidFail.kind, "unavailable_evidence");
  assert.equal(raidFail.decision.reason, "read");
  assert.ok(raidFail.cause instanceof D1Failed);
  assert.equal(raidFail.cause.operation, "raid.readRaid");
  assert.equal(raidFail.cause.cause, raidBoom);

  h.dbHooks.onBefore = undefined;

  const noChannelEnv: RosterSaveEnv = { FORM_SECRET: SECRET, JOBS: h.env.JOBS };
  const noChannel = await runDirect(noChannelEnv);

  assert.equal(noChannel.kind, "unavailable_evidence");
  assert.equal(noChannel.decision.reason, "channel");
  assert.equal(noChannel.decision.message, CHANNEL_UNAVAILABLE_MESSAGE);

  const reserveStill400 = await runDirect(noChannelEnv, [{ id: 1, group: null, role: "healer" }]);

  assert.equal(reserveStill400.kind, "refused");
  assert.equal(reserveStill400.decision.status, 400);

  const noJobsEnv: RosterSaveEnv = { FORM_SECRET: SECRET, DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: CHIEF_CHANNEL };
  const noJobs = await runDirect(noJobsEnv);

  assert.equal(noJobs.kind, "unavailable_evidence");

  const noSecretEnv: RosterSaveEnv = { FORM_SECRET: "", JOBS: h.env.JOBS, DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: CHIEF_CHANNEL };
  const noSecret = await runDirect(noSecretEnv);

  assert.equal(noSecret.kind, "unavailable_evidence");
  assert.equal(noSecret.decision.reason, "binding");

  const lineupBoom = new Error("lineup query failed");
  const lineupFail = await runDirect(h.env, DEFAULT_SEATS, () => tryD1("roster-save-test.readLineup", async () => { throw lineupBoom; }));

  assert.equal(lineupFail.kind, "unavailable_evidence");
  assert.equal(lineupFail.decision.reason, "read");
  assert.ok(lineupFail.cause instanceof D1Failed);
  assert.equal(lineupFail.cause.operation, "roster-save-test.readLineup");
  assert.equal(lineupFail.cause.cause, lineupBoom);

  const leaseError = new LeaseLost("run closed");

  await assert.rejects(() => runDirect(h.env, DEFAULT_SEATS, () => tryD1("roster-save-test.readLineup", async () => { throw leaseError; })), error => error === leaseError);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM members") && sql.includes("rank IN")) throw leaseError;
  };

  await assert.rejects(() => runDirect(), error => error === leaseError);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raids")) throw leaseError;
  };

  await assert.rejects(() => runDirect(), error => error === leaseError);
  h.dbHooks.onBefore = undefined;

  h.dbHooks.onBatchBefore = () => { throw leaseError; };

  await assert.rejects(() => runDirect(), error => error === leaseError);
  h.dbHooks.onBatchBefore = undefined;

  assert.equal(h.proposalCount(), 0);
  assert.equal(h.jobCount(), 0);

  const fallbackEnv: RosterSaveEnv = { FORM_SECRET: SECRET, JOBS: h.env.JOBS, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL };
  const saved = await runDirect(fallbackEnv);

  assert.equal(saved.kind, "applied");
  assert.equal(saved.decision.channelId, OFFICERS_CHANNEL);
  assert.equal(saved.decision.outcome, "saved");
  assert.equal(saved.decision.notification, "queued");
});

test("runRosterSave separates unknown_commit before and after owner commit and recovers cleanly on retry", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);
  const expectedProposalId = await rosterSaveProposalId(OFFICER, 1, KEY, view.revision, DEFAULT_SEATS);

  const attempt = (now = NOW) => saveRoster(h, { idempotencyKey: KEY, revision: view.revision, source: "website", now });

  const beforeBoom = new Error("batch rejected before write");

  h.dbHooks.onBatchBefore = () => { throw beforeBoom; };

  const beforeResult = await attempt();

  h.dbHooks.onBatchBefore = undefined;

  assert.equal(beforeResult.kind, "unknown_commit");
  assert.equal(beforeResult.decision.proposalId, expectedProposalId);
  assert.ok(beforeResult.cause instanceof D1Failed);
  assert.equal(beforeResult.cause.operation, "raid.buildRosterProposal.batch");
  assert.equal(beforeResult.cause.cause, beforeBoom);

  assert.equal(h.proposalCount(), 0);
  assert.equal(h.jobCount(), 0);

  const afterBoom = new Error("lost reply after batch commit");

  h.dbHooks.onBatchAfter = () => { throw afterBoom; };

  const afterResult = await attempt();

  h.dbHooks.onBatchAfter = undefined;

  assert.equal(afterResult.kind, "unknown_commit");
  assert.equal(afterResult.decision.proposalId, expectedProposalId);
  assert.ok(afterResult.cause instanceof D1Failed);
  assert.equal(afterResult.cause.operation, "raid.buildRosterProposal.batch");
  assert.equal(afterResult.cause.cause, afterBoom);

  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 0);
  assert.equal(h.sent.length, 0);

  const recovered = await attempt(LATER_BEFORE_EXPIRY);

  assert.equal(recovered.kind, "applied");
  assert.equal(recovered.decision.outcome, "already_saved");
  assert.equal(recovered.decision.proposalId, expectedProposalId);
  assert.equal(recovered.decision.notification, "queued");

  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 1);
  assert.equal(h.sent.length, 1);

  const secondRetry = await attempt(LATER_BEFORE_EXPIRY);

  assert.equal(secondRetry.kind, "applied");
  assert.equal(secondRetry.decision.outcome, "already_saved");
  assert.equal(secondRetry.decision.notification, "already_queued");

  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 1);
  assert.equal(h.actionCount(), 2);
  assert.equal(h.sent.length, 1);
});

test("runRosterSave reports saved_incomplete_notification for card and queue failures and retries honestly", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);
  const expectedProposalId = await rosterSaveProposalId(OFFICER, 1, KEY, view.revision, DEFAULT_SEATS);
  const expectedJobId = `raid-command:roster-proposal:${expectedProposalId}`;

  const attempt = (now = NOW) => saveRoster(h, { idempotencyKey: KEY, revision: view.revision, source: "website", now });

  const cardBoom = new Error("card action read failed");

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raid_command_actions") && sql.includes("action = 'swap'")) throw cardBoom;
  };

  const cardFail = await attempt();

  h.dbHooks.onBefore = undefined;
  assert.equal(cardFail.kind, "saved_incomplete_notification");
  assert.equal(cardFail.decision.reason, "card_unavailable");
  assert.equal(cardFail.decision.status, 503);
  assert.equal(cardFail.decision.proposalId, expectedProposalId);
  assert.equal(cardFail.decision.proposalStatus, "created");
  assert.equal("jobId" in cardFail.decision, false);
  assert.ok(cardFail.cause instanceof D1Failed);
  assert.equal(cardFail.cause.operation, "raid-command.readRosterRevision");
  assert.equal(cardFail.cause.cause, cardBoom);

  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 0);

  const jobInsertBoom = new Error("jobs table locked");

  h.dbHooks.onBefore = sql => {
    if (sql.includes("INSERT OR IGNORE INTO jobs")) throw jobInsertBoom;
  };

  const jobInsertFail = await attempt();

  h.dbHooks.onBefore = undefined;
  assert.equal(jobInsertFail.kind, "saved_incomplete_notification");
  assert.equal(jobInsertFail.decision.reason, "queue_unavailable");
  assert.equal(jobInsertFail.decision.status, 503);
  assert.equal(jobInsertFail.decision.proposalStatus, "existing");
  assert.equal(jobInsertFail.decision.jobId, expectedJobId);
  assert.ok(jobInsertFail.cause instanceof D1Failed);
  assert.equal(jobInsertFail.cause.operation, "jobs.create");
  assert.equal(jobInsertFail.cause.cause, jobInsertBoom);

  assert.equal(h.jobCount(), 0);

  const queueBoom = new Error("queue unavailable");

  h.queueHooks.onSend = () => { throw queueBoom; };

  const queueFail = await attempt();

  assert.equal(queueFail.kind, "saved_incomplete_notification");
  assert.equal(queueFail.decision.reason, "queue_unavailable");
  assert.equal(queueFail.decision.status, 503);
  assert.equal(queueFail.decision.jobId, expectedJobId);
  assert.ok(queueFail.cause instanceof D1Failed);
  assert.equal(queueFail.cause.operation, "raid-commands.sendProposalCard");
  assert.equal(queueFail.cause.cause, queueBoom);

  assert.equal(h.jobCount(), 1);
  assert.equal(h.allJobs()[0]?.state, "created");
  assert.equal(h.sent.length, 0);

  const stillDown = await attempt();

  assert.equal(stillDown.kind, "saved_incomplete_notification", "retry while queue is still down must not falsely succeed");
  assert.equal(h.jobCount(), 1);
  assert.equal(h.sent.length, 0);

  h.queueHooks.onSend = undefined;
  const recovered = await attempt(LATER_BEFORE_EXPIRY);

  assert.equal(recovered.kind, "applied");
  assert.equal(recovered.decision.outcome, "already_saved");
  assert.equal(recovered.decision.notification, "queued");
  assert.equal(recovered.decision.jobId, expectedJobId);

  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 1);
  assert.equal(h.allJobs()[0]?.state, "enqueued");
  assert.equal(h.sent.length, 1);

  h.database.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(expectedJobId);
  const failedJob = await attempt(LATER_BEFORE_EXPIRY);

  assert.equal(failedJob.kind, "saved_incomplete_notification");
  assert.equal(failedJob.decision.reason, "notification_failed");
  assert.equal(failedJob.decision.status, 503);
  assert.equal(failedJob.decision.jobId, expectedJobId);

  assert.equal(h.sent.length, 1);

  h.database.prepare("UPDATE jobs SET state = 'created' WHERE id = ?").run(expectedJobId);
  await runEffect(h.db, runRaidCommandMaintenance({ JOBS: h.queue }, LATER_BEFORE_EXPIRY));
  assert.equal(h.allJobs()[0]?.state, "enqueued");
  assert.equal(h.sent.length, 2);

  const job = readJobRecord(h, expectedJobId);
  assert.ok(job);
  const { posts, transport } = makeDiscordRecorder();

  const processed = await runEffect(h.env, processRaidCommandJob(
    job, h.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(LATER_BEFORE_EXPIRY),
  ));

  assert.equal(processed, true);
  assert.equal(posts.length, 1);
});

test("runRosterSave reports proposal_changed when draft disappears before card build and tolerates markEnqueued fault after send", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raid_command_actions") && sql.includes("action = 'swap'")) {
      h.database.exec("UPDATE raid_roster_proposals SET status = 'confirmed' WHERE raid_id = 1");
    }
  };

  const changed = await saveRoster(h, { idempotencyKey: KEY, revision: view.revision, source: "website", now: NOW });

  h.dbHooks.onBefore = undefined;
  assert.equal(changed.kind, "saved_incomplete_notification");
  assert.equal(changed.decision.reason, "proposal_changed");
  assert.equal(changed.decision.status, 409);
  assert.equal(changed.decision.message, PROPOSAL_CHANGED_MESSAGE);
  assert.equal("jobId" in changed.decision, false);

  const nextView = await h.readView(1);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("SET state = 'enqueued'")) throw new Error("markEnqueued timeout");
  };

  const saved = await saveRoster(h, { idempotencyKey: "roster-save-key-0002", revision: nextView.revision, source: "website", now: NOW });

  h.dbHooks.onBefore = undefined;
  assert.equal(saved.kind, "applied");
  assert.equal(h.sent.length, 1);
  assert.equal(h.allJobs()[0]?.state, "created");

  const leaseError = new LeaseLost("lost during markEnqueued");

  h.dbHooks.onBefore = sql => {
    if (sql.includes("SET state = 'enqueued'")) throw leaseError;
  };

  await assert.rejects(() => saveRoster(h, { idempotencyKey: "roster-save-key-0002", revision: nextView.revision, source: "website", now: NOW }), error => error === leaseError);
});

test("a delayed roster save cannot queue a newer card in the earlier channel", async t => {
  for (const source of ["website", "activity"] as const) {
    const h = createHarness();

    t.after(() => h.close());
    const view = await h.readView(1);

    h.dbHooks.onBefore = async (sql, values) => {
      if (!sql.includes("SELECT COUNT(*) AS n FROM raid_command_actions")) return;
      h.dbHooks.onBefore = undefined;
      const proposalId = Schema.decodeUnknownSync(Schema.String)(values[0]);
      const actionId = "swap-before-notify";

      await runEffect(h.d1, createProposalAction({ member_id: OFFICER }, {
        id: actionId, proposalId, actorId: OFFICER, action: "swap", payload: "", now: NOW, expiresAt: "2026-11-10T18:30:00.000Z",
      }));
      assert.equal(await runEffect(h.d1, swapRosterProposal({ member_id: OFFICER }, {
        proposalId, actionId, mainMember: RAIDER, reserveMember: OFFICER, now: NOW, cardChannelId: "300000000000000099",
      })), "updated");
    };

    const result = await saveRoster(h, { idempotencyKey: KEY, revision: view.revision, source, now: NOW, seats: [{ id: 1, group: 1, role: "healer" }, { id: 2, group: null, role: "healer" }] });

    assert.equal(result.kind, "saved_incomplete_notification");
    assert.equal(result.decision.reason, "proposal_changed");
    assert.equal(h.database.prepare("SELECT card_intent_state FROM raid_roster_proposals").get()?.["card_intent_state"], "pending");
    assert.equal(h.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0);
  }
});

test("lost-reply retries reject changed seats, superseded drafts, swaps, expired drafts, and away players", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const initial = await h.readView(1);
  const seats: readonly Seat[] = [{ id: 1, group: 1, role: "healer" }, { id: 2, group: null, role: "healer" }];

  const save = (override: { readonly key?: string; readonly seats?: readonly Seat[]; readonly revision?: string; readonly now?: string; readonly actor?: EventActor } = {}) =>
    runEffect(h.env, runRosterSave(h.env, {
      actor: override.actor ?? makeActor(),
      raidId: 1,
      idempotencyKey: override.key ?? KEY,
      revision: override.revision ?? initial.revision,
      seats: override.seats ?? seats,
      source: "website",
      now: override.now ?? NOW,
      readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
    }));

  const first = await save();

  assert.equal(first.kind, "applied");
  const proposalId = first.decision.proposalId;

  const diffSeats = await save({ seats: [{ id: 1, group: 2, role: "healer" }] });

  assert.equal(diffSeats.kind, "refused");
  assert.equal(diffSeats.decision.status, 409);

  h.database.exec(`INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('${RAIDER}', '2026-11-11', '2026-11-11', '${NOW}')`);
  const awayRetry = await save();

  assert.equal(awayRetry.kind, "refused");
  assert.equal(awayRetry.decision.status, 409);
  h.database.exec(`DELETE FROM absences WHERE member_id = '${RAIDER}'`);

  const expiredRetry = await save({ now: AFTER_EXPIRY });

  assert.equal(expiredRetry.kind, "refused");
  assert.equal(expiredRetry.decision.status, 409);
  assert.match(expiredRetry.decision.message, /cannot be used again/u);

  await runEffect(h.d1, createProposalAction({ member_id: OFFICER }, {
    id: "swap-test-action",
    proposalId,
    actorId: OFFICER,
    action: "swap",
    payload: "",
    now: NOW,
    expiresAt: "2026-11-10T18:30:00.000Z",
  }));

  const swapped = await runEffect(h.d1, swapRosterProposal({ member_id: OFFICER }, {
    proposalId,
    actionId: "swap-test-action",
    mainMember: RAIDER,
    reserveMember: OFFICER,
    now: NOW,
  }));

  assert.equal(swapped, "updated");
  const afterSwap = await save();

  assert.equal(afterSwap.kind, "refused");
  assert.equal(afterSwap.decision.status, 409);

  const afterSwapView = await h.readView(1);

  const second = await save({
    actor: makeActor({ memberId: OFFICER_TWO }),
    key: "roster-save-key-0002",
    revision: afterSwapView.revision,
    seats: [{ id: 3, group: 1, role: "tank" }],
  });

  assert.equal(second.kind, "applied");
  const staleRetry = await save();

  assert.equal(staleRetry.kind, "refused");
  assert.equal(staleRetry.decision.status, 409);
  assert.equal(h.proposalCount(), 2);
});

test("the roster lineup lets an officer seat a signed-up Member in an optional raid only", async t => {
  const h = createHarness();

  t.after(() => h.close());

  h.database.exec(`
    INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000099', 'Social Member', 'member', '[]', '${NOW}');
    INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (9, '400000000000000099', 'Willow', 'Dale', 'priest', 'holy', 'healer', 1);
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, '400000000000000099', 9, 'in', '${NOW}'), (4, '400000000000000099', 9, 'in', '${NOW}');
  `);

  const official = await h.readView(1);
  const optional = await h.readView(4);

  assert.equal(official.players.find(player => player.id === 9)?.blocked, "Social member");
  assert.equal(optional.players.find(player => player.id === 9)?.blocked, null);
});

test("saving identical seats to a slash-command draft reuses the owner proposal id without duplicating jobs", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const built = await runEffect(h.d1, buildRosterProposal({ member_id: OFFICER }, {
    proposalId: "rp1000000000001",
    raidId: 1,
    localDate: "2026-11-11",
    now: NOW,
    expiresAt: "2026-11-10T18:30:00.000Z",
    seats: [{ character: "Juniper Reed", role: "tank", group: 2, seat: "main" }],
  }));

  assert.equal(built.kind, "created");
  const view = await h.readView(1);

  const result = await saveRoster(h, { idempotencyKey: KEY, revision: view.revision, seats: [{ id: 1, group: 2, role: "tank" }], source: "website", now: NOW });

  assert.equal(result.kind, "applied");
  assert.equal(result.decision.outcome, "already_saved");
  assert.equal(result.decision.proposalId, "rp1000000000001");
  assert.equal(result.decision.jobId, "raid-command:roster-proposal:rp1000000000001");

  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 1);
});

test("roster save logs only the failure code and stage for a 503 response", async t => {
  const h = createHarness();

  t.after(() => h.close());
  await h.loginWebsite(OFFICER);
  const { revision } = await h.readView(1);
  const logged = t.mock.method(console, "error", () => {});

  const save = async (message: string) => {
    const response = await h.requestWebsite("/events/api/rosters/1", "POST", { revision, seats: [...DEFAULT_SEATS] });

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: message });
  };

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raids")) throw new Error("SQLITE_BUSY: private data");
  };

  await save("The raid could not be read. Try again.");
  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM absences")) throw new Error("D1_ERROR: database is locked");
  };

  await save("The roster could not be read. Try again.");
  h.dbHooks.onBefore = undefined;
  h.dbHooks.onBatchBefore = () => { throw new Error(`SQLITE_CONSTRAINT: ${KEY} ${OFFICER} ${SECRET}`); };

  await save("The roster save could not be confirmed. Try again.");
  h.dbHooks.onBatchBefore = undefined;
  h.queueHooks.onSend = () => { throw new Error("network: private message"); };

  await save("Proposal saved, but the officer channel card could not be queued. Try again.");

  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [
    [JSON.stringify({ event: "roster_save", outcome: "unavailable_evidence", reason: "read", failure: "database:busy" })],
    [JSON.stringify({ event: "roster_save", outcome: "unavailable_evidence", reason: "read", failure: "database:locked" })],
    [JSON.stringify({ event: "roster_save", outcome: "unknown_commit", failure: "database:constraint" })],
    [JSON.stringify({ event: "roster_save", outcome: "saved_incomplete_notification", reason: "queue_unavailable", failure: "network" })],
  ]);
});

test("website and Activity produce matching HTTP wire shapes, status ordering, and replay safety", async t => {
  const h = createHarness();

  t.after(() => h.close());

  const sendBoth = async (
    path: string,
    method: string,
    body?: Schema.Json,
    options: { readonly key?: string | null; readonly now?: string } = {},
  ) => {
    const web = await h.requestWebsite(path, method, body, options);
    const act = await h.requestActivity(path, method, body, options);

    return {
      webStatus: web.status,
      webBody: await web.json(),
      webCache: web.headers.get("Cache-Control"),
      actStatus: act.status,
      actBody: await act.json(),
      actCache: act.headers.get("Cache-Control"),
    };
  };

  await h.loginWebsite(RAIDER);
  await h.loginActivity(RAIDER);

  for (const path of ["/events/api/rosters/1", "/events/api/rosters/0", "/events/api/rosters/999"]) {
    const denied = await sendBoth(path, "POST", {}, { key: null });

    assert.equal(denied.webStatus, 403, path);
    assert.equal(denied.actStatus, 403, path);
    assert.deepEqual(Schema.decodeUnknownSync(errorSchema, strictFields)(denied.webBody), { error: OFFICER_ONLY_MESSAGE });
    assert.deepEqual(Schema.decodeUnknownSync(errorSchema, strictFields)(denied.actBody), { error: OFFICER_ONLY_MESSAGE });
  }

  await h.loginWebsite(OFFICER);
  await h.loginActivity(OFFICER);

  assert.equal((await h.requestWebsite("/events/api/rosters")).status, 200);
  assert.equal((await h.requestActivity("/events/api/rosters/1")).status, 200);
  assert.equal((await h.requestWebsite("/events/api/rosters/1", "DELETE")).status, 405);

  for (const path of ["/events/api/rosters", "/events/api/rosters/0", "/events/api/rosters/abc", "/events/api/rosters/99999999999999999999", "/events/api/rosters/2", "/events/api/rosters/3", "/events/api/rosters/999"]) {
    const missing = await sendBoth(path, "POST", {}, { key: null });

    assert.equal(missing.webStatus, 404, path);
    assert.equal(missing.actStatus, 404, path);
    assert.deepEqual(Schema.decodeUnknownSync(errorSchema, strictFields)(missing.webBody), { error: UPCOMING_RAID_MESSAGE });
    assert.deepEqual(Schema.decodeUnknownSync(errorSchema, strictFields)(missing.actBody), { error: UPCOMING_RAID_MESSAGE });
  }

  const badKey = await sendBoth("/events/api/rosters/1", "POST", { revision: REVISION, seats: [...DEFAULT_SEATS] }, { key: "too-short" });

  assert.equal(badKey.webStatus, 400);
  assert.equal(badKey.actStatus, 400);
  assert.deepEqual(Schema.decodeUnknownSync(errorSchema, strictFields)(badKey.webBody), { error: INVALID_SEATS_MESSAGE });

  const badBody = await sendBoth("/events/api/rosters/1", "POST", { revision: REVISION, seats: [...DEFAULT_SEATS], extra: true });

  assert.equal(badBody.webStatus, 400);
  assert.equal(badBody.actStatus, 400);

  const reserveOnly = await sendBoth("/events/api/rosters/1", "POST", { revision: REVISION, seats: [{ id: 1, group: null, role: "healer" }] });

  assert.equal(reserveOnly.webStatus, 400);
  assert.equal(reserveOnly.actStatus, 400);

  const { JOBS: _jobs, ...envWithoutJobs } = h.env;

  h.setEnv(envWithoutJobs);
  const noChannel = await sendBoth("/events/api/rosters/1", "POST", { revision: REVISION, seats: [...DEFAULT_SEATS] });

  h.setEnv(h.env);
  assert.equal(noChannel.webStatus, 503);
  assert.equal(noChannel.actStatus, 503);
  assert.deepEqual(Schema.decodeUnknownSync(errorSchema, strictFields)(noChannel.webBody), { error: CHANNEL_UNAVAILABLE_MESSAGE });

  const view = await h.readView(1);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM absences")) throw new Error("lineup outage");
  };

  const lineupDown = await runEffect(h.env, rosterApi(
    new Request("https://tiger.test/events/api/rosters/1", { method: "POST", headers: { "Idempotency-Key": KEY } }),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    makeActor(),
    NOW,
    "website",
    async () => ({ revision: view.revision, seats: [...DEFAULT_SEATS] }),
  ));

  h.dbHooks.onBefore = undefined;
  assert.equal(lineupDown.status, 503);
  assert.equal(lineupDown.headers.get("Cache-Control"), "private, no-store");
  Schema.decodeUnknownSync(errorSchema, strictFields)(await lineupDown.json());

  h.queueHooks.onSend = () => { throw new Error("queue down"); };

  const incomplete = await sendBoth("/events/api/rosters/1", "POST", { revision: view.revision, seats: [...DEFAULT_SEATS] });

  h.queueHooks.onSend = undefined;
  assert.equal(incomplete.webStatus, 503);
  assert.equal(incomplete.actStatus, 503);
  assert.match(Schema.decodeUnknownSync(errorSchema, strictFields)(incomplete.webBody).error, /Proposal saved/u);
  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 1);
  assert.equal(h.sent.length, 0);

  const recovered = await sendBoth("/events/api/rosters/1", "POST", { revision: view.revision, seats: [...DEFAULT_SEATS] }, { now: LATER_BEFORE_EXPIRY });

  assert.equal(recovered.webStatus, 200);
  assert.equal(recovered.actStatus, 200);
  assert.equal(recovered.webCache, "private, no-store");
  assert.equal(recovered.actCache, "private, no-store");
  assert.deepEqual(Schema.decodeUnknownSync(okSchema, strictFields)(recovered.webBody), { ok: true });
  assert.deepEqual(Schema.decodeUnknownSync(okSchema, strictFields)(recovered.actBody), { ok: true });
  assert.equal(h.proposalCount(), 1);
  assert.equal(h.jobCount(), 1);
  assert.equal(h.sent.length, 1);

  const conflict = await sendBoth("/events/api/rosters/1", "POST", { revision: view.revision, seats: [{ id: 1, group: 1, role: "tank" }] });

  assert.equal(conflict.webStatus, 409);
  assert.equal(conflict.actStatus, 409);

  const postDirect = (body: Schema.Json, key = "roster-save-key-0099") => runEffect(h.env, rosterApi(
    new Request("https://tiger.test/events/api/rosters/1", { method: "POST", headers: { "Idempotency-Key": key } }),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    makeActor(),
    NOW,
    "website",
    async () => body,
  ));

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM members") && sql.includes("rank IN")) throw new Error("officer check down");
  };

  const accessDown = await postDirect({ revision: view.revision, seats: [...DEFAULT_SEATS] });

  h.dbHooks.onBefore = undefined;
  assert.equal(accessDown.status, 503);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raids")) throw new Error("raid check down");
  };

  const raidDown = await postDirect({ revision: view.revision, seats: [...DEFAULT_SEATS] });

  h.dbHooks.onBefore = undefined;
  assert.equal(raidDown.status, 503);

  const freshView = await h.readView(1);

  h.dbHooks.onBatchBefore = () => { throw new Error("owner write down"); };

  const ownerDown = await postDirect({ revision: freshView.revision, seats: [{ id: 3, group: 1, role: "tank" }] });

  h.dbHooks.onBatchBefore = undefined;
  assert.equal(ownerDown.status, 503);
  Schema.decodeUnknownSync(errorSchema, strictFields)(await ownerDown.json());

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raid_command_actions") && sql.includes("action = 'swap'")) {
      h.database.exec("UPDATE raid_roster_proposals SET status = 'confirmed' WHERE raid_id = 1 AND status = 'draft'");
    }
  };

  const proposalChanged = await postDirect({ revision: freshView.revision, seats: [{ id: 3, group: 1, role: "tank" }] }, "roster-save-key-0100");

  h.dbHooks.onBefore = undefined;
  assert.equal(proposalChanged.status, 409);
  assert.deepEqual(Schema.decodeUnknownSync(errorSchema, strictFields)(await proposalChanged.json()), { error: PROPOSAL_CHANGED_MESSAGE });
});

function readJobRecord(h: ReturnType<typeof createHarness>, jobId: string) {
  const row = h.database.prepare(`
    SELECT id, job_key, kind, payload, state, attempts, attempt_base + attempts AS lease, result_ref, error, created_at, updated_at, finished_at
    FROM jobs WHERE id = ?
  `).get(jobId);

  return row === undefined
    ? null
    : Schema.decodeUnknownSync(Schema.Struct({
      id: Schema.String,
      job_key: Schema.String,
      kind: Schema.String,
      payload: Schema.String,
      state: Schema.Literals(["created", "enqueued", "running", "posting", "done", "failed"]),
      attempts: Schema.Finite,
      lease: Schema.Finite,
      result_ref: Schema.NullOr(Schema.String),
      error: Schema.NullOr(Schema.String),
      created_at: Schema.String,
      updated_at: Schema.String,
      finished_at: Schema.NullOr(Schema.String),
    }))(row);
}

function makeDiscordRecorder(channelId = CHIEF_CHANNEL) {
  const requests: { readonly method: string; readonly path: string; readonly body: string | null }[] = [];
  const posts: string[] = [];
  let nextId = 200;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body === undefined || init.body === null ? null : String(init.body);

    requests.push({ method, path: url.pathname, body });

    if (method === "POST" && url.pathname === `/api/v10/channels/${channelId}/messages`) {
      posts.push(body ?? "");
      nextId += 1;

      return Response.json({ id: `900000000000000${nextId}` });
    }

    if (method === "GET" && url.pathname === `/api/v10/channels/${channelId}/messages`) {
      return Response.json([]);
    }

    throw new Error(`Unexpected Discord delivery request: ${method} ${url.pathname}`);
  };

  return { requests, posts, transport };
}

test("maintenance recovers interrupted website and Activity roster saves without request or job id and stores no secret", async t => {
  for (const source of ROSTER_SAVE_SOURCES) {
    const h = createHarness();

    t.after(() => h.close());
    const view = await h.readView(1);
    const key = `roster-save-key-${source}`;
    const expectedProposalId = await rosterSaveProposalId(OFFICER, 1, key, view.revision, DEFAULT_SEATS);
    const expectedJobId = `raid-command:roster-proposal:${expectedProposalId}`;

    const runSave = (now = NOW) => saveRoster(h, { idempotencyKey: key, revision: view.revision, source, now });

    if (source === "website") {
      h.dbHooks.onBatchAfter = () => { throw new Error("stopped right after batch commit"); };
    } else {
      h.dbHooks.onBefore = sql => {
        if (sql.includes("FROM raid_command_actions") && sql.includes("action = 'swap'")) {
          throw new Error("stopped before card build");
        }
      };
    }

    const interrupted = await runSave();

    h.dbHooks.onBatchAfter = undefined;
    h.dbHooks.onBefore = undefined;
    assert.equal(interrupted.kind, source === "website" ? "unknown_commit" : "saved_incomplete_notification", `${source}: interrupted after commit`);
    assert.equal(h.proposalCount(), 1, `${source}: proposal committed`);
    assert.equal(h.jobCount(), 0, `${source}: no job created before crash`);
    assert.equal(h.sent.length, 0, `${source}: nothing enqueued before crash`);

    const stored = Schema.decodeUnknownSync(Schema.Struct({
      card_channel_id: Schema.NullOr(Schema.String),
      card_actor_id: Schema.NullOr(Schema.String),
      card_intent_state: Schema.NullOr(Schema.String),
      card_intent_attempts: Schema.Finite,
    }))(h.database.prepare("SELECT card_channel_id, card_actor_id, card_intent_state, card_intent_attempts FROM raid_roster_proposals WHERE id = ?").get(expectedProposalId));

    assert.deepEqual(stored, {
      card_channel_id: CHIEF_CHANNEL,
      card_actor_id: OFFICER,
      card_intent_state: "pending",
      card_intent_attempts: 0,
    }, `${source}: durable scoped intent saved in pending state`);

    const storedRow = JSON.stringify(h.database.prepare("SELECT * FROM raid_roster_proposals WHERE id = ?").get(expectedProposalId));

    assert.equal(storedRow.includes(SECRET), false, `${source}: signing secret must not be stored in D1`);
    assert.equal(storedRow.includes("synthetic-bot-token"), false, `${source}: bot token must not be stored in D1`);

    await runEffect(h.db, runRaidCommandMaintenance({ JOBS: h.queue }, LATER_BEFORE_EXPIRY));
    assert.equal(h.jobCount(), 0, `${source}: maintenance without FORM_SECRET does not create an unsigned job`);
    assert.equal(
      Schema.decodeUnknownSync(Schema.Struct({ card_intent_attempts: Schema.Finite, card_intent_state: Schema.NullOr(Schema.String) }))(h.database.prepare("SELECT card_intent_attempts, card_intent_state FROM raid_roster_proposals WHERE id = ?").get(expectedProposalId)).card_intent_attempts,
      0,
      `${source}: missing FORM_SECRET does not consume a retry attempt`,
    );

    await runEffect(h.db, runRaidCommandMaintenance({ JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
    assert.equal(h.jobCount(), 1, `${source}: maintenance creates deterministic card job without request or job id`);
    assert.deepEqual(h.sent, [expectedJobId], `${source}: maintenance enqueues deterministic job once`);
    assert.equal(readJobRecord(h, expectedJobId)?.state, "enqueued");
    assert.equal(
      Schema.decodeUnknownSync(Schema.Struct({ card_intent_state: Schema.NullOr(Schema.String) }))(h.database.prepare("SELECT card_intent_state FROM raid_roster_proposals WHERE id = ?").get(expectedProposalId)).card_intent_state,
      "queued",
      `${source}: intent transitions to queued once job exists`,
    );

    const discord = makeDiscordRecorder();
    const job = readJobRecord(h, expectedJobId);

    assert.ok(job !== null);
    assert.equal(await runEffect(h.env, processRaidCommandJob(job, h.env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(LATER_BEFORE_EXPIRY))), true);
    assert.equal(discord.posts.length, 1, `${source}: recovered job posts card once`);

    await runEffect(h.db, runRaidCommandMaintenance({ ...h.env, JOBS: h.queue, FORM_SECRET: SECRET }, "2026-11-10T18:15:00.000Z"));
    assert.equal(h.jobCount(), 1, `${source}: repeat maintenance creates no duplicate job`);
    assert.equal(h.sent.length, 1, `${source}: repeat maintenance sends no duplicate queue message`);

    const lateRetry = await runSave("2026-11-10T18:15:00.000Z");

    assert.equal(lateRetry.kind, "applied", `${source}: late retry converges cleanly`);

    if (lateRetry.kind === "applied") {
      assert.equal(lateRetry.decision.outcome, "already_saved");
      assert.equal(lateRetry.decision.jobId, expectedJobId);
      assert.equal(lateRetry.decision.notification, "already_queued");
    }

    assert.equal(h.jobCount(), 1);
    assert.equal(h.actionCount(), 2);
    assert.equal(h.sent.length, 1);
    assert.equal(discord.posts.length, 1);
  }
});

test("maintenance leaves non-website drafts and pre-commit failures untouched and recovers reused slash drafts", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const emptyView = await h.readView(1);

  h.dbHooks.onBatchBefore = () => { throw new Error("failed before batch commit"); };

  const preCommit = await saveRoster(h, { idempotencyKey: "roster-save-precommit", revision: emptyView.revision, source: "website", now: NOW });

  h.dbHooks.onBatchBefore = undefined;
  assert.equal(preCommit.kind, "unknown_commit");
  await runEffect(h.db, runRaidCommandMaintenance({ JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
  assert.equal(h.proposalCount(), 0, "pre-commit failure writes no proposal");
  assert.equal(h.jobCount(), 0, "pre-commit failure leaves no intent for maintenance");
  assert.equal(h.sent.length, 0);

  const slashBuilt = await runEffect(h.d1, buildRosterProposal({ member_id: OFFICER }, {
    proposalId: "rp1slashonly001",
    raidId: 1,
    localDate: "2026-11-11",
    now: NOW,
    expiresAt: "2026-11-10T18:30:00.000Z",
    seats: [{ character: "Juniper Reed", role: "tank", group: 2, seat: "main" }],
  }));

  assert.equal(slashBuilt.kind, "created");

  await runEffect(h.db, runRaidCommandMaintenance({ JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
  assert.equal(h.jobCount(), 0, "maintenance must not manufacture cards for non-website/Activity proposals");
  assert.equal(h.sent.length, 0);

  const view = await h.readView(1);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("INSERT OR IGNORE INTO raid_command_actions")) {
      throw new Error("interrupted reusing slash draft");
    }
  };

  const reusedFail = await saveRoster(h, { idempotencyKey: "roster-save-key-reuse", revision: view.revision, seats: [{ id: 1, group: 2, role: "tank" }], source: "website", now: NOW });

  h.dbHooks.onBefore = undefined;
  assert.equal(reusedFail.kind, "saved_incomplete_notification");
  assert.equal(h.jobCount(), 0);

  await runEffect(h.db, runRaidCommandMaintenance({ ...h.env, JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
  assert.equal(h.jobCount(), 1, "interrupted website save reusing slash draft recovers via owner proposal id");
  assert.deepEqual(h.sent, ["raid-command:roster-proposal:rp1slashonly001"]);
});

test("maintenance skips superseded, expired, and cancelled interrupted saves and bounds repeated card-build retries", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);
  const firstKey = "roster-save-key-old1";
  const firstId = await rosterSaveProposalId(OFFICER, 1, firstKey, view.revision, DEFAULT_SEATS);

  h.dbHooks.onBatchAfter = () => { throw new Error("interrupted first save"); };

  const first = await saveRoster(h, { idempotencyKey: firstKey, revision: view.revision, source: "website", now: NOW });

  h.dbHooks.onBatchAfter = undefined;
  assert.equal(first.kind, "unknown_commit");
  assert.equal(h.jobCount(), 0);

  const afterFirst = await h.readView(1);
  const replacementSeats: readonly Seat[] = [{ id: 3, group: 1, role: "tank" }];
  const secondKey = "roster-save-key-new1";
  const secondId = await rosterSaveProposalId(OFFICER_TWO, 1, secondKey, afterFirst.revision, replacementSeats);

  const second = await saveRoster(h, { actor: makeActor({ memberId: OFFICER_TWO }), idempotencyKey: secondKey, revision: afterFirst.revision, seats: replacementSeats, source: "activity", now: "2026-11-10T18:01:00.000Z" });

  assert.equal(second.kind, "applied");
  await runEffect(h.db, runRaidCommandMaintenance({ ...h.env, JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
  assert.equal(readJobRecord(h, `raid-command:roster-proposal:${firstId}`), null, "replaced interrupted draft gets no card job");
  assert.ok(readJobRecord(h, `raid-command:roster-proposal:${secondId}`) !== null, "replacement draft keeps its job");

  const retryHarness = createHarness();

  t.after(() => retryHarness.close());
  const retryView = await retryHarness.readView(1);
  const retryKey = "roster-save-key-retry";
  const retryId = await rosterSaveProposalId(OFFICER, 1, retryKey, retryView.revision, DEFAULT_SEATS);

  retryHarness.dbHooks.onBatchAfter = () => { throw new Error("interrupted"); };

  await saveRoster(retryHarness, { idempotencyKey: retryKey, revision: retryView.revision, source: "website", now: NOW });

  retryHarness.dbHooks.onBatchAfter = undefined;

  let buildAttempts = 0;

  retryHarness.dbHooks.onBefore = sql => {
    if (sql.includes("INSERT OR IGNORE INTO raid_command_actions")) {
      buildAttempts += 1;
      throw new Error("persistent card build failure");
    }
  };

  for (let minute = 1; minute <= MAX_JOB_ATTEMPTS + 3; minute += 1) {
    const at = new Date(Date.parse(NOW) + minute * 60_000).toISOString();

    await runEffect(retryHarness.db, runRaidCommandMaintenance({ JOBS: retryHarness.queue, FORM_SECRET: SECRET }, at));

    if (minute === 1) {
      await runEffect(retryHarness.db, runRaidCommandMaintenance({ JOBS: retryHarness.queue, FORM_SECRET: SECRET }, "2026-11-10T18:01:30.000Z"));
      assert.equal(buildAttempts, 1, "maintenance skips duplicate tick inside retry delay window");
    }
  }

  retryHarness.dbHooks.onBefore = undefined;
  assert.equal(buildAttempts, MAX_JOB_ATTEMPTS, `maintenance must stop retrying after ${MAX_JOB_ATTEMPTS} attempts`);
  assert.equal(readJobRecord(retryHarness, `raid-command:roster-proposal:${retryId}`), null);
  assert.equal(
    Schema.decodeUnknownSync(Schema.Struct({ card_intent_state: Schema.NullOr(Schema.String), card_intent_attempts: Schema.Finite }))(retryHarness.database.prepare("SELECT card_intent_state, card_intent_attempts FROM raid_roster_proposals WHERE id = ?").get(retryId)).card_intent_state,
    "failed",
    "exhausted intent moves to failed",
  );

  for (const reason of ["expired", "cancelled"] as const) {
    const staleHarness = createHarness();

    t.after(() => staleHarness.close());
    const staleView = await staleHarness.readView(1);

    staleHarness.dbHooks.onBatchAfter = () => { throw new Error("interrupted"); };

    await saveRoster(staleHarness, { idempotencyKey: `roster-save-key-${reason}`, revision: staleView.revision, source: "website", now: NOW });

    staleHarness.dbHooks.onBatchAfter = undefined;

    if (reason === "cancelled") {
      staleHarness.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");
    }

    const tick = reason === "expired" ? AFTER_EXPIRY : LATER_BEFORE_EXPIRY;

    await runEffect(staleHarness.db, runRaidCommandMaintenance({ ...staleHarness.env, JOBS: staleHarness.queue, FORM_SECRET: SECRET }, tick));
    assert.equal(staleHarness.jobCount(), 0, `${reason}: maintenance creates no job for stale interrupted save`);
    assert.equal(staleHarness.sent.length, 0);
  }
});

test("maintenance sends once per tick when queue.send fails after recovering a pending card job", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);
  const expectedProposalId = await rosterSaveProposalId(OFFICER, 1, KEY, view.revision, DEFAULT_SEATS);
  const expectedJobId = `raid-command:roster-proposal:${expectedProposalId}`;

  h.dbHooks.onBatchAfter = () => { throw new Error("interrupted"); };

  await saveRoster(h, { idempotencyKey: KEY, revision: view.revision, source: "website", now: NOW });

  h.dbHooks.onBatchAfter = undefined;
  let sendAttempts = 0;

  h.queueHooks.onSend = () => {
    sendAttempts += 1;
    throw new Error("queue down during recovery");
  };

  await runEffect(h.db, runRaidCommandMaintenance({ ...h.env, JOBS: h.queue, FORM_SECRET: SECRET }, "2026-11-10T18:01:00.000Z"));
  assert.equal(sendAttempts, 1, "one send attempt per tick when queue is down");
  assert.equal(readJobRecord(h, expectedJobId)?.state, "created");

  h.queueHooks.onSend = undefined;
  await runEffect(h.db, runRaidCommandMaintenance({ ...h.env, JOBS: h.queue, FORM_SECRET: SECRET }, "2026-11-10T18:02:00.000Z"));
  assert.deepEqual(h.sent, [expectedJobId]);
  assert.equal(readJobRecord(h, expectedJobId)?.state, "enqueued");
});

test("worker and maintenance suppress stale created and enqueued roster-proposal jobs before Discord send while delivering valid controls", async t => {
  const cases = ["replaced", "confirmed", "expired-boundary", "expired-after", "cancelled", "started", "swapped"] as const;

  for (const initialState of ["created", "enqueued"] as const) {
    for (const reason of cases) {
      const h = createHarness();

      t.after(() => h.close());
      const seats: readonly Seat[] = [{ id: 1, group: 1, role: "healer" }, { id: 2, group: null, role: "healer" }];
      const view = await h.readView(1);

      const saved = await saveRoster(h, { idempotencyKey: `key-${initialState}-${reason}`, revision: view.revision, seats, source: "website", now: NOW });

      assert.equal(saved.kind, "applied");
      const proposalId = saved.decision.proposalId;
      const jobId = saved.decision.jobId;
      let replacementJobId: string | null = null;
      let deliveryAt = LATER_BEFORE_EXPIRY;

      h.database.prepare("UPDATE jobs SET state = ? WHERE id = ?").run(initialState, jobId);

      if (reason === "replaced") {
        const nextView = await h.readView(1, "2026-11-10T18:02:00.000Z");

        const replacement = await saveRoster(h, { actor: makeActor({ memberId: OFFICER_TWO }), idempotencyKey: `key-next-${initialState}`, revision: nextView.revision, seats: [{ id: 3, group: 1, role: "tank" }], source: "website", now: "2026-11-10T18:02:00.000Z" });

        assert.equal(replacement.kind, "applied");
        replacementJobId = replacement.decision.jobId;
      } else if (reason === "confirmed") {
        await runEffect(h.d1, createProposalAction({ member_id: OFFICER }, {
          id: `confirm-${initialState}`,
          proposalId,
          actorId: OFFICER,
          action: "confirm",
          payload: "",
          now: "2026-11-10T18:02:00.000Z",
          expiresAt: "2026-11-10T18:30:00.000Z",
        }));

        assert.equal(await runEffect(h.d1, confirmRosterProposal({ member_id: OFFICER }, {
          proposalId,
          actionId: `confirm-${initialState}`,
          now: "2026-11-10T18:02:00.000Z",
        })), "updated");
      } else if (reason === "expired-boundary") {
        deliveryAt = "2026-11-10T18:30:00.000Z";
      } else if (reason === "expired-after") {
        deliveryAt = AFTER_EXPIRY;
      } else if (reason === "cancelled") {
        h.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");
      } else if (reason === "started") {
        h.database.prepare("UPDATE raids SET starts_at = ? WHERE id = 1").run("2026-11-10T18:05:00.000Z");
      } else {
        const swapAction = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(h.database.prepare("SELECT id FROM raid_command_actions WHERE proposal_id = ? AND action = 'swap' AND consumed_at IS NULL").get(proposalId));

        assert.equal(await runEffect(h.d1, swapRosterProposal({ member_id: OFFICER }, {
          proposalId,
          actionId: swapAction.id,
          mainMember: RAIDER,
          reserveMember: OFFICER,
          now: "2026-11-10T18:02:00.000Z",
        })), "updated");
      }

      const discord = makeDiscordRecorder();
      const staleJob = readJobRecord(h, jobId);

      assert.ok(staleJob !== null);
      assert.equal(await runEffect(h.env, processRaidCommandJob(staleJob, h.env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(deliveryAt))), true);
      assert.equal(discord.requests.length, 0, `${initialState}/${reason}: stale job must make zero Discord requests`);
      const completed = readJobRecord(h, jobId);

      assert.equal(completed?.state, "done", `${initialState}/${reason}: stale job completes as suppressed`);
      assert.equal(completed?.result_ref, null, `${initialState}/${reason}: suppressed job records no Discord receipt`);

      if (replacementJobId !== null) {
        const currentJob = readJobRecord(h, replacementJobId);

        assert.ok(currentJob !== null);
        assert.equal(await runEffect(h.env, processRaidCommandJob(currentJob, h.env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(deliveryAt))), true);
        assert.equal(discord.posts.length, 1, `${initialState}/replaced: valid replacement job still posts once`);
      }

      if (reason === "swapped") {
        const proposal = await runEffect(h.d1, readRosterProposal(proposalId));
        const raid = await runEffect(h.d1, readRaid(1));

        assert.ok(proposal !== null && raid !== null);
        const swappedCard = await runEffect(h.d1, rosterProposalCard(proposal, raid, OFFICER, "2026-11-10T18:03:00.000Z", SECRET, 1));

        assert.ok(swappedCard !== null);
        assert.equal(swappedCard.key, `roster-proposal:${proposalId}:1`);
        const swappedJobId = `raid-command:${swappedCard.key}`;

        h.database.prepare(`
          INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
          VALUES (?, ?, 'raid_command_post', ?, ?, 0, ?, ?)
        `).run(swappedJobId, swappedJobId, JSON.stringify({ channel_id: CHIEF_CHANNEL, message: swappedCard.payload }), initialState, NOW, NOW);

        const swappedJob = readJobRecord(h, swappedJobId);

        assert.ok(swappedJob !== null);
        assert.equal(await runEffect(h.env, processRaidCommandJob(swappedJob, h.env, withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), () => new Date(deliveryAt))), true);
        assert.equal(discord.posts.length, 1, `${initialState}/swapped: current revision-1 card still posts once`);
      }
    }
  }

  const maintHarness = createHarness();

  t.after(() => maintHarness.close());
  const view = await maintHarness.readView(1);

  const liveSave = await saveRoster(maintHarness, { idempotencyKey: "key-maint-stale1", revision: view.revision, source: "website", now: NOW });

  assert.equal(liveSave.kind, "applied");
  const staleJobId = liveSave.decision.jobId;

  maintHarness.database.prepare("UPDATE jobs SET state = 'created' WHERE id = ?").run(staleJobId);
  maintHarness.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");
  maintHarness.sent.length = 0;

  await runEffect(maintHarness.db, runRaidCommandMaintenance({ JOBS: maintHarness.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
  assert.equal(maintHarness.sent.length, 0, "maintenance must not re-enqueue a stale created roster-proposal job");
  assert.equal(readJobRecord(maintHarness, staleJobId)?.state, "done");
  assert.equal(readJobRecord(maintHarness, staleJobId)?.result_ref, null);

  const validHarness = createHarness();

  t.after(() => validHarness.close());
  const validView = await validHarness.readView(1);

  const validSave = await saveRoster(validHarness, { idempotencyKey: "key-valid-ctrl01", revision: validView.revision, source: "website", now: NOW });

  assert.equal(validSave.kind, "applied");
  const validJobId = validSave.decision.jobId;

  validHarness.database.prepare("UPDATE jobs SET state = 'created' WHERE id = ?").run(validJobId);
  validHarness.sent.length = 0;
  await runEffect(validHarness.db, runRaidCommandMaintenance({ JOBS: validHarness.queue, FORM_SECRET: SECRET }, "2026-11-10T18:29:59.000Z"));
  assert.deepEqual(validHarness.sent, [validJobId], "maintenance still re-enqueues a live created roster-proposal job");

  const validDiscord = makeDiscordRecorder();
  const validJob = readJobRecord(validHarness, validJobId);

  assert.ok(validJob !== null);
  assert.equal(await runEffect(validHarness.env, processRaidCommandJob(validJob, validHarness.env, withDiscordGlobalLimit(validDiscord.transport, createDiscordGlobalLimit()), () => new Date("2026-11-10T18:29:59.000Z"))), true);
  assert.equal(validDiscord.posts.length, 1, "valid job delivers one second before expiry");
});

for (const phase of ["history", "lost reply"] as const) {
  test(`a raid cancelled during card delivery preserves the correct receipt after ${phase}`, async t => {
    const h = createHarness();

    t.after(() => h.close());
    const view = await h.readView(1);

    const saved = await saveRoster(h, { idempotencyKey: "card-delivery-race-1", revision: view.revision, source: "website", now: NOW });

    assert.equal(saved.kind, "applied");
    const id = saved.decision.jobId;
    const messageId = "900000000000000201";
    const messages: object[] = [];
    const cancel = () => h.database.exec("UPDATE raids SET status = 'cancelled' WHERE id = 1");

    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input));

      assert.equal(url.pathname, `/api/v10/channels/${CHIEF_CHANNEL}/messages`);

      if (init?.method === "POST") {
        const payload = Schema.decodeUnknownSync(looseObject)(JSON.parse(String(init.body)));

        messages.push({ ...payload, id: messageId, channel_id: CHIEF_CHANNEL, author: { id: BOT, bot: true } });

        if (phase === "lost reply") throw new Error("Lost card reply");

        return Response.json({ id: messageId });
      }

      if (phase === "history") cancel();

      return Response.json(messages);
    };

    const deliver = async () => {
      const job = readJobRecord(h, id);

      assert.ok(job);

      return runEffect(h.env, processRaidCommandJob(job, h.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(LATER_BEFORE_EXPIRY)));
    };

    if (phase === "lost reply") {
      await assert.rejects(deliver(), /Lost card reply/u);
      cancel();
      h.sent.length = 0;
      await runEffect(h.db, runRaidCommandMaintenance({ JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
      assert.deepEqual(h.sent, [id]);
    }

    await deliver();
    assert.equal(messages.length, phase === "history" ? 0 : 1);
    assert.equal(readJobRecord(h, id)?.result_ref, phase === "history" ? null : `${CHIEF_CHANNEL}:${messageId}`);
    assert.equal(readJobRecord(h, id)?.state, "done");
    assert.equal(h.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = ?").get(id)?.["n"], 0);
  });
}

function findRosterProposalDispatches(files: readonly { readonly path: string; readonly source: string }[]) {
  const found: { readonly path: string; readonly count: number }[] = [];

  for (const file of files) {
    const matches = stripComments(file.source).match(/\bbuildRosterProposal\s*\(/gu);

    if (matches !== null && matches.length > 0) {
      found.push({ path: file.path, count: matches.length });
    }
  }

  return found;
}

test("bot source removes the evaluateRosterSave bypass and keeps event roster save dispatch in events-roster-save-action", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const files = collectTsFiles(srcRoot);
  const eventFiles = files.filter(file => file.path.startsWith("events"));

  assert.deepEqual(findRosterProposalDispatches(eventFiles), [{ path: "events-roster-save-action.ts", count: 1 }]);

  const routesCode = stripComments(readFileSync(join(srcRoot, "events-rosters.ts"), "utf8"));

  assert.match(routesCode, /\brunRosterSave\b/u, "events-rosters.ts must route saves through runRosterSave");

  const adapterCode = stripComments(readFileSync(join(srcRoot, "events-roster-save-action.ts"), "utf8"));

  assert.equal(/\b(?:evaluateRosterSave|RosterSaveRuntime|RosterSaveProblem|runSync|runFork)\b/u.test(adapterCode), false);
  assert.equal(/\bEffect\.runPromise\b/u.test(adapterCode), false);
  assert.match(adapterCode, /\brunEffect\s*\(\s*rosterSave\b/u);
  assert.match(adapterCode, /\bRosterSaveRequest\b/u);
  assert.match(adapterCode, /\bRosterSaveAccess\b/u);
  assert.match(adapterCode, /\bRequestTime\b/u);

  const capabilityCode = stripComments(readFileSync(join(srcRoot, "capabilities/roster-save.ts"), "utf8"));

  assert.equal(/events-roster-save-action|bot-run-state|\b(?:evaluateRosterSave|RosterSaveRuntime|RosterSaveProblem|decideRosterSave|decodeUnknownEffect)\b/u.test(capabilityCode), false);
  assert.equal(/\.\/action\.ts|\bactionInput\b/u.test(capabilityCode), false);
  assert.equal(/\bcause\s*:/u.test(capabilityCode), false, "capability tagged errors must not carry raw causes");
});

test("rosterSave returns safe typed failures without private causes across unavailable, unknown_commit, and notification stages", async () => {
  const unavailable = await run(rosterSave, makeInput(), servicesOf(() =>
    Effect.fail(new RosterSaveEvidenceUnavailable({ reason: "access", message: "Access down." })),
  ));

  assert.ok(Result.isFailure(unavailable) && !(unavailable.failure instanceof InvalidInput));
  assert.deepEqual(unavailable.failure, {
    outcome: "unavailable_evidence",
    raidId: 1,
    source: "website",
    reason: "access",
    message: "Access down.",
  });
  assert.equal("cause" in unavailable.failure, false);

  const expectedProposalId = await rosterSaveProposalId(OFFICER, 1, KEY, REVISION, DEFAULT_SEATS);

  const unknownCommit = await run(rosterSave, makeInput(), servicesOf(() => Effect.succeed({
    actor: { memberId: OFFICER, canManageRosters: true },
    raid: { id: 1, status: "planned", starts_at: RAID_START },
    prepare: () => Effect.succeed({
      channelId: CHIEF_CHANNEL,
      revision: REVISION,
      expectedDraft: null,
      players: DEFAULT_PLAYERS,
      save: () => Effect.fail(new RosterSaveCommitUnknown({ message: "The roster save could not be confirmed. Try again." })),
    }),
  })));

  assert.ok(Result.isFailure(unknownCommit) && !(unknownCommit.failure instanceof InvalidInput));
  assert.deepEqual(unknownCommit.failure, {
    outcome: "unknown_commit",
    raidId: 1,
    proposalId: expectedProposalId,
    source: "website",
    message: "The roster save could not be confirmed. Try again.",
  });
  assert.equal("cause" in unknownCommit.failure, false);

  const incompleteWithJob = await run(rosterSave, makeInput(), servicesOf(() => Effect.succeed({
    actor: { memberId: OFFICER, canManageRosters: true },
    raid: { id: 1, status: "planned", starts_at: RAID_START },
    prepare: () => Effect.succeed({
      channelId: CHIEF_CHANNEL,
      revision: REVISION,
      expectedDraft: null,
      players: DEFAULT_PLAYERS,
      save: () => Effect.succeed({
        kind: "created",
        proposal: { id: expectedProposalId, raid_id: 1 },
        notify: () => Effect.fail(new RosterSaveNotificationIncomplete({
          reason: "queue_unavailable",
          status: 503,
          message: "Queue down.",
          jobId: "raid-command:job-1",
        })),
      }),
    }),
  })));

  assert.ok(Result.isFailure(incompleteWithJob) && !(incompleteWithJob.failure instanceof InvalidInput));
  assert.deepEqual(incompleteWithJob.failure, {
    outcome: "saved_incomplete_notification",
    raidId: 1,
    proposalId: expectedProposalId,
    proposalStatus: "created",
    source: "website",
    reason: "queue_unavailable",
    status: 503,
    message: "Queue down.",
    jobId: "raid-command:job-1",
  });
  assert.equal("cause" in incompleteWithJob.failure, false);

  const incompleteNoJob = await run(rosterSave, makeInput(), servicesOf(() => Effect.succeed({
    actor: { memberId: OFFICER, canManageRosters: true },
    raid: { id: 1, status: "planned", starts_at: RAID_START },
    prepare: () => Effect.succeed({
      channelId: CHIEF_CHANNEL,
      revision: REVISION,
      expectedDraft: null,
      players: DEFAULT_PLAYERS,
      save: () => Effect.succeed({
        kind: "existing",
        proposal: { id: expectedProposalId, raid_id: 1 },
        notify: () => Effect.fail(new RosterSaveNotificationIncomplete({
          reason: "card_unavailable",
          status: 503,
          message: "Card down.",
        })),
      }),
    }),
  })));

  assert.ok(Result.isFailure(incompleteNoJob) && !(incompleteNoJob.failure instanceof InvalidInput));
  assert.equal("jobId" in incompleteNoJob.failure, false);
  assert.equal("cause" in incompleteNoJob.failure, false);
});

test("production entry points run rosterSave.handler once per valid save, skip it on invalid input, and keep source and recovery intact", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);
  const loaded = await runEffect(h.db, loadRosterSaveTarget(makeActor(), 1, NOW));

  assert.equal(loaded.kind, "ok");

  let dbReadsOnInvalid = 0;

  h.dbHooks.onBefore = () => { dbReadsOnInvalid += 1; };

  const malformedCases: readonly RosterSaveInput[] = [
    { ...makeInput(), raidId: 0 },
    { ...makeInput(), raidId: -1 },
    { ...makeInput(), idempotencyKey: "short" },
    { ...makeInput(), idempotencyKey: "bad_underscore_key_01" },
    { ...makeInput(), revision: "short" },
    { ...makeInput(), seats: [] },
    { ...makeInput(), seats: [{ id: 1, group: 9, role: "tank" }] },
  ];

  for (const candidate of malformedCases) {
    const invalid: { readonly kind: string } = await runEffect(h.db, runRosterSave(h.env, {
      actor: makeActor({ memberId: OFFICER_TWO }),
      verified: loaded.verified,
      raidId: candidate.raidId,
      idempotencyKey: candidate.idempotencyKey,
      revision: candidate.revision,
      seats: candidate.seats,
      source: "website",
      now: NOW,
      readLineup: (raid: { readonly id: number }, _d: string, at: string) => h.readLineupFor(raid.id, at),
    }));

    assert.equal(invalid.kind, "invalid");
  }

  h.dbHooks.onBefore = undefined;
  assert.equal(dbReadsOnInvalid, 0, "malformed runRosterSave inputs must not touch D1");

  const mismatchedRaid = await runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    verified: loaded.verified,
    raidId: 4,
    idempotencyKey: KEY,
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  })).then(() => "resolved" as const, error => error);

  assert.ok(mismatchedRaid instanceof Error);
  assert.match(mismatchedRaid.message, /does not match/u);

  const staleVerified = await runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor({ memberId: OFFICER_TWO }),
    verified: loaded.verified,
    raidId: 1,
    idempotencyKey: KEY,
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  })).then(() => "resolved" as const, error => error);

  assert.ok(staleVerified instanceof Error);
  assert.match(staleVerified.message, /does not match/u);

  h.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);

  const demoted = await runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: KEY,
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  }));

  h.database.prepare("UPDATE members SET rank = 'officer' WHERE id = ?").run(OFFICER);
  assert.equal(demoted.kind, "refused");
  assert.equal(demoted.decision.status, 403);
  assert.equal(demoted.decision.reason, "not_allowed");
  assert.equal(h.proposalCount(), 0);

  let prePrepareOfficerLookups = 0;

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM members") && sql.includes("rank IN")) prePrepareOfficerLookups += 1;
  };

  const directSaved = await runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    verified: loaded.verified,
    raidId: 1,
    idempotencyKey: "roster-save-hc-0001",
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "activity",
    now: NOW,
    readLineup: (raid, _d, at) => Effect.suspend(() => {
      h.dbHooks.onBefore = undefined;

      return h.readLineupFor(raid.id, at);
    }),
  }));

  h.dbHooks.onBefore = undefined;
  assert.equal(directSaved.kind, "applied");
  assert.equal(directSaved.decision.outcome, "saved");
  assert.equal(directSaved.decision.source, "activity");
  assert.equal(prePrepareOfficerLookups, 0, "matching verified target skips repeat isServingOfficer lookup before prepare");

  const cardLease = new LeaseLost("lost during card build");
  const nextView = await h.readView(1);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raid_command_actions") && sql.includes("action = 'swap'")) throw cardLease;
  };

  await assert.rejects(() => runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-hc-lease1",
    revision: nextView.revision,
    seats: [{ id: 3, group: 1, role: "tank" }],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  })), error => error === cardLease);
  h.dbHooks.onBefore = undefined;

  const skipLease = new LeaseLost("lost during card intent skip");
  const skipView = await h.readView(1);

  h.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raid_command_actions") && sql.includes("action = 'swap'")) {
      h.database.exec("UPDATE raid_roster_proposals SET status = 'confirmed' WHERE raid_id = 1 AND status = 'draft'");
    }

    if (sql.includes("SET card_intent_state = ?")) throw skipLease;
  };

  await assert.rejects(() => runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-hc-lease2",
    revision: skipView.revision,
    seats: [{ id: 1, group: 1, role: "tank" }],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  })), error => error === skipLease);
  h.dbHooks.onBefore = undefined;

  const queueLease = new LeaseLost("lost during queue send");
  const queueLeaseView = await h.readView(1);
  let queueLeaseHit = false;

  h.queueHooks.onSend = () => {
    queueLeaseHit = true;
    throw queueLease;
  };

  await assert.rejects(() => runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-hc-lease3",
    revision: queueLeaseView.revision,
    seats: [{ id: 1, group: 2, role: "tank" }],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  })), error => error === queueLease);
  h.queueHooks.onSend = undefined;
  assert.equal(queueLeaseHit, true);

  const apiView = await h.readView(1);

  const badApi = await runEffect(h.env, rosterApi(
    new Request("https://tiger.test/events/api/rosters/1", { method: "POST", headers: { "Idempotency-Key": "short" } }),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    makeActor(),
    NOW,
    "website",
    async () => ({ revision: apiView.revision, seats: [...DEFAULT_SEATS] }),
  ));

  assert.equal(badApi.status, 400);

  const okApi = await runEffect(h.env, rosterApi(
    new Request("https://tiger.test/events/api/rosters/1", { method: "POST", headers: { "Idempotency-Key": "roster-save-hc-api1" } }),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    makeActor(),
    NOW,
    "website",
    async () => ({ revision: apiView.revision, seats: [...DEFAULT_SEATS] }),
  ));

  assert.equal(okApi.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(okSchema, strictFields)(await okApi.json()), { ok: true });

  await h.loginWebsite(RAIDER);
  await h.loginActivity(RAIDER);
  assert.equal((await h.requestWebsite("/events/api/rosters/1", "POST", { revision: apiView.revision, seats: [...DEFAULT_SEATS] })).status, 403);
  assert.equal((await h.requestActivity("/events/api/rosters/1", "POST", { revision: apiView.revision, seats: [...DEFAULT_SEATS] })).status, 403);

  await h.loginWebsite(OFFICER);
  await h.loginActivity(OFFICER);
  assert.equal((await h.requestWebsite("/events/api/rosters/999", "POST", { revision: apiView.revision, seats: [...DEFAULT_SEATS] })).status, 404);
  assert.equal((await h.requestActivity("/events/api/rosters/0", "POST", { revision: apiView.revision, seats: [...DEFAULT_SEATS] })).status, 404);
  assert.equal((await h.requestWebsite("/events/api/rosters/1", "POST", { revision: apiView.revision, seats: [...DEFAULT_SEATS], extra: true })).status, 400);
  assert.equal((await h.requestActivity("/events/api/rosters/1", "POST", { revision: apiView.revision, seats: [...DEFAULT_SEATS] }, { key: null })).status, 400);

  const webBadJson = await runEffect(h.env, handleEventRequest(
    new Request("https://tiger.test/events/api/rosters/1", {
      method: "POST",
      headers: {
        Cookie: `tt_event_session=${SESSION}`,
        Origin: "https://tiger.test",
        "X-CSRF-Token": await applicationSignatures(SECRET).sign("csrf", `events:${SESSION}`),
        "Idempotency-Key": "roster-save-hc-badj1",
        "Content-Type": "application/json",
      },
      body: "{bad",
    }),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    () => new Date(NOW),
  ));

  assert.equal(webBadJson?.status, 400);

  const webReserve = await h.requestWebsite("/events/api/rosters/1", "POST", { revision: apiView.revision, seats: [{ id: 1, group: null, role: "healer" }] }, { key: "roster-save-hc-res1" });
  const actReserve = await h.requestActivity("/events/api/rosters/1", "POST", { revision: apiView.revision, seats: [{ id: 1, group: null, role: "healer" }] }, { key: "roster-save-hc-res2" });

  assert.equal(webReserve.status, 400);
  assert.equal(actReserve.status, 400);

  const webView = await h.readView(1);
  const webKey = "roster-save-hc-web1";
  const webProposalId = await rosterSaveProposalId(OFFICER, 1, webKey, webView.revision, [{ id: 2, group: 1, role: "ranged" }]);

  h.dbHooks.onBatchAfter = () => { throw new Error("lost batch reply on website"); };

  const webLost = await h.requestWebsite("/events/api/rosters/1", "POST", { revision: webView.revision, seats: [{ id: 2, group: 1, role: "ranged" }] }, { key: webKey });

  h.dbHooks.onBatchAfter = undefined;
  assert.equal(webLost.status, 503);

  await runEffect(h.db, runRaidCommandMaintenance({ ...h.env, JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
  const expectedWebJobId = `raid-command:roster-proposal:${webProposalId}`;

  assert.equal(readJobRecord(h, expectedWebJobId)?.state, "enqueued");
  const webRetry = await h.requestWebsite("/events/api/rosters/1", "POST", { revision: webView.revision, seats: [{ id: 2, group: 1, role: "ranged" }] }, { key: webKey, now: LATER_BEFORE_EXPIRY });

  assert.equal(webRetry.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(okSchema, strictFields)(await webRetry.json()), { ok: true });

  const actView = await h.readView(1, LATER_BEFORE_EXPIRY);
  const actKey = "roster-save-hc-act1";
  const actSaved = await h.requestActivity("/events/api/rosters/1", "POST", { revision: actView.revision, seats: [{ id: 3, group: 2, role: "tank" }] }, { key: actKey, now: LATER_BEFORE_EXPIRY });

  assert.equal(actSaved.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(okSchema, strictFields)(await actSaved.json()), { ok: true });
});

test("interleaved runRosterSave calls isolate private per-call causes and omit cause on non-exception failures", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const view = await h.readView(1);

  const lineupGate = deferred();
  const lineupEntered = deferred();
  const lineupCause = new Error("interleaved lineup failure");

  const batchGate = deferred();
  const batchEntered = deferred();
  const batchCause = new Error("interleaved lost batch reply");
  const innerBatch = h.d1.batch;

  assert.ok(innerBatch !== undefined);

  const accessGate = deferred();
  const accessEntered = deferred();
  const accessCause = new Error("interleaved access failure");

  const accessDb: D1Database = {
    prepare: sql => {
      const stmt = h.d1.prepare(sql);

      if (!sql.includes("FROM members") || !sql.includes("rank IN")) return stmt;

      const wrap = (inner: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...values) => wrap(inner.bind(...values)),
        first: async () => {
          accessEntered.resolve();
          await accessGate.promise;
          throw accessCause;
        },
        all: () => inner.all(),
        run: () => inner.run(),
      });

      return wrap(stmt);
    },
  };

  const batchDb: D1Database = {
    prepare: sql => h.d1.prepare(sql),
    batch: async statements => {
      await innerBatch.call(h.d1, statements);

      batchEntered.resolve();
      await batchGate.promise;
      throw batchCause;
    },
  };

  const queueHarness = createHarness();

  t.after(() => queueHarness.close());
  const queueView = await queueHarness.readView(1);
  const queueGate = deferred();
  const queueEntered = deferred();
  const queueCause = new Error("interleaved queue failure");

  const queueEnv: RosterSaveEnv = {
    ...queueHarness.env,
    JOBS: {
      async send() {
        queueEntered.resolve();
        await queueGate.promise;
        throw queueCause;
      },
    },
  };

  const changedHarness = createHarness();

  t.after(() => changedHarness.close());
  const changedView = await changedHarness.readView(1);

  changedHarness.dbHooks.onBefore = sql => {
    if (sql.includes("FROM raid_command_actions") && sql.includes("action = 'swap'")) {
      changedHarness.database.exec("UPDATE raid_roster_proposals SET status = 'confirmed' WHERE raid_id = 1 AND status = 'draft'");
    }

    if (sql.includes("SET card_intent_state = ?")) {
      throw new Error("ignored intent skip failure");
    }
  };

  const okHarness = createHarness();

  t.after(() => okHarness.close());
  const okView = await okHarness.readView(1);
  const noChannelEnv: RosterSaveEnv = { FORM_SECRET: SECRET, JOBS: h.queue };

  const lineupCall = runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-line1",
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: () => tryD1("roster-save-test.readLineup", async () => {
      lineupEntered.resolve();
      await lineupGate.promise;
      throw lineupCause;
    }),
  }));

  const batchCall = runEffect(batchDb, runRosterSave({ ...h.env }, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-bat1",
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  }));

  const queueCall = runEffect(queueHarness.d1, runRosterSave(queueEnv, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-que1",
    revision: queueView.revision,
    seats: [...DEFAULT_SEATS],
    source: "activity",
    now: NOW,
    readLineup: (raid, _d, at) => queueHarness.readLineupFor(raid.id, at),
  }));

  const accessCall = runEffect(accessDb, runRosterSave({ ...h.env }, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-acc1",
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  }));

  await Promise.all([accessEntered.promise, lineupEntered.promise, batchEntered.promise, queueEntered.promise]);

  const channelCall = runEffect(h.d1, runRosterSave(noChannelEnv, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-chn1",
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  }));

  const changedCall = runEffect(changedHarness.env, runRosterSave(changedHarness.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-chg1",
    revision: changedView.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: NOW,
    readLineup: (raid, _d, at) => changedHarness.readLineupFor(raid.id, at),
  }));

  const okCall = runEffect(okHarness.env, runRosterSave(okHarness.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-ok01",
    revision: okView.revision,
    seats: [...DEFAULT_SEATS],
    source: "activity",
    now: NOW,
    readLineup: (raid, _d, at) => okHarness.readLineupFor(raid.id, at),
  }));

  queueGate.resolve();
  batchGate.resolve();
  lineupGate.resolve();
  accessGate.resolve();

  const [accessOutcome, lineupOutcome, batchOutcome, queueOutcome, channelOutcome, changedOutcome, okOutcome] = await Promise.all([
    accessCall,
    lineupCall,
    batchCall,
    queueCall,
    channelCall,
    changedCall,
    okCall,
  ]);

  assert.equal(accessOutcome.kind, "unavailable_evidence");
  assert.equal(accessOutcome.decision.reason, "access");
  assert.ok(accessOutcome.cause instanceof D1Failed);
  assert.equal(accessOutcome.cause.operation, "membership.isServingOfficer");
  assert.equal(accessOutcome.cause.cause, accessCause);

  assert.equal(lineupOutcome.kind, "unavailable_evidence");
  assert.equal(lineupOutcome.decision.reason, "read");
  assert.ok(lineupOutcome.cause instanceof D1Failed);
  assert.equal(lineupOutcome.cause.cause, lineupCause);

  assert.equal(batchOutcome.kind, "unknown_commit");
  assert.ok(batchOutcome.cause instanceof D1Failed);
  assert.equal(batchOutcome.cause.operation, "raid.buildRosterProposal.batch");
  assert.equal(batchOutcome.cause.cause, batchCause);

  assert.equal(queueOutcome.kind, "saved_incomplete_notification");
  assert.equal(queueOutcome.decision.reason, "queue_unavailable");
  assert.ok(queueOutcome.cause instanceof D1Failed);
  assert.equal(queueOutcome.cause.cause, queueCause);

  assert.equal(channelOutcome.kind, "unavailable_evidence");
  assert.equal(channelOutcome.decision.reason, "channel");
  assert.equal("cause" in channelOutcome, false);

  assert.equal(changedOutcome.kind, "saved_incomplete_notification");
  assert.equal(changedOutcome.decision.reason, "proposal_changed");
  assert.equal(changedOutcome.decision.status, 409);
  assert.equal("cause" in changedOutcome, false, "ignored card intent skip failure must not attach a cause");

  assert.equal(okOutcome.kind, "applied");
  assert.equal(okOutcome.decision.outcome, "saved");
  assert.equal("cause" in okOutcome, false);

  await runEffect(h.d1, runRaidCommandMaintenance({ JOBS: h.queue, FORM_SECRET: SECRET }, LATER_BEFORE_EXPIRY));
  const expectedBatchJob = `raid-command:roster-proposal:${batchOutcome.decision.proposalId}`;

  assert.equal(readJobRecord(h, expectedBatchJob)?.state, "enqueued");

  const recovered = await runEffect(h.env, runRosterSave(h.env, {
    actor: makeActor(),
    raidId: 1,
    idempotencyKey: "roster-save-int-bat1",
    revision: view.revision,
    seats: [...DEFAULT_SEATS],
    source: "website",
    now: LATER_BEFORE_EXPIRY,
    readLineup: (raid, _d, at) => h.readLineupFor(raid.id, at),
  }));

  assert.equal(recovered.kind, "applied");
  assert.equal(recovered.decision.outcome, "already_saved");
  assert.equal(recovered.decision.notification, "already_queued");
});

test("rosterSave rejects a deep extra field and an array with a replaced method before authorization", async () => {
  const base = makeInput();
  const seats = [...base.seats];
  const services = servicesOf(() => Effect.die(new Error("Unexpected authorization")));

  Object.defineProperty(seats, "every", { value: () => { throw new Error("Called an input method"); } });
  let extra: Schema.Json = null;

  for (let depth = 0; depth < 20_000; depth++) extra = [extra];

  for (const input of [{ ...base, extra }, { ...base, seats }]) {
    const result = await run(rosterSave, input, services);

    assert.ok(Result.isFailure(result) && result.failure instanceof InvalidInput);
  }
});

test("rosterSave pins strict JSON boundaries, code-point revisions, seat bounds, trusted service order, and replay", async () => {
  let authorizeCalls = 0;

  const unusedServices = servicesOf(() => {
    authorizeCalls += 1;

    return Effect.die(new Error("authorize must not run"));
  });

  const base = makeInput();
  const sparseSeats: Schema.Json[] = [{ id: 1, group: 1, role: "tank" }];

  sparseSeats.length = 2;
  const tooManySeats = Array.from({ length: 101 }, (_, index) => ({ id: index + 1, group: 1, role: "melee" as const }));
  const protoRoot: Schema.Json = JSON.parse(`${JSON.stringify(base).slice(0, -1)},"__proto__":{}}`);
  const protoSeat: Schema.Json = JSON.parse('{"id":1,"group":1,"role":"tank","__proto__":{}}');
  const inheritedRoot: Schema.Json = Object.assign(Object.create({ extra: 1 }), base);

  const prototype = Object.assign(Object.create(null), { extra: 1 });
  const indirectRoot: Schema.Json = Object.assign(Object.create(prototype), base);
  const indirectSeat: Schema.Json = Object.assign(Object.create(prototype), { id: 1, group: 1, role: "tank" });

  const inheritedRootRequired: Schema.Json = Object.assign(Object.create({ raidId: 1 }), {
    idempotencyKey: base.idempotencyKey,
    revision: base.revision,
    seats: base.seats,
  });

  const inheritedSeat: Schema.Json = Object.assign(Object.create({ extra: 1 }), { id: 1, group: 1, role: "tank" });
  const inheritedSeatRequired: Schema.Json = Object.assign(Object.create({ id: 1 }), { group: 1, role: "tank" });
  const dateProtoRoot: Schema.Json = Object.assign(Object.create(Date.prototype), base);
  const rootUndefExtra: Schema.Json = Object.assign(Object.create(Object.prototype), base, { extra: undefined });
  const seatUndefExtra: Schema.Json = Object.assign(Object.create(Object.prototype), { id: 1, group: 1, role: "tank", extra: undefined });

  const invalidCases: readonly { readonly label: string; readonly value: Schema.Json }[] = [
    { label: "null root", value: null },
    { label: "extra root field", value: { ...base, extra: true } },
    { label: "zero raid", value: { ...base, raidId: 0 } },
    { label: "negative raid", value: { ...base, raidId: -2 } },
    { label: "fractional raid", value: { ...base, raidId: 1.5 } },
    { label: "short key", value: { ...base, idempotencyKey: "short-key" } },
    { label: "underscore key", value: { ...base, idempotencyKey: "bad_underscore_key_01" } },
    { label: "short revision", value: { ...base, revision: "a".repeat(63) } },
    { label: "long revision", value: { ...base, revision: "a".repeat(65) } },
    { label: "empty seats", value: { ...base, seats: [] } },
    { label: "extra seat field", value: { ...base, seats: [{ id: 1, group: 1, role: "tank", extra: 1 }] } },
    { label: "group nine", value: { ...base, seats: [{ id: 1, group: 9, role: "tank" }] } },
    { label: "invalid role", value: { ...base, seats: [{ id: 1, group: 1, role: "dps" }] } },
    { label: "raidId negative zero", value: { ...base, raidId: -0 } },
    { label: "raidId above max safe integer", value: { ...base, raidId: Number.MAX_SAFE_INTEGER + 1 } },
    { label: "raidId 1e20", value: { ...base, raidId: 1e20 } },
    { label: "raidId NaN", value: { ...base, raidId: Number.NaN } },
    { label: "raidId Infinity", value: { ...base, raidId: Number.POSITIVE_INFINITY } },
    { label: "raidId string", value: { ...base, raidId: "1" } },
    { label: "key length 15", value: { ...base, idempotencyKey: "k".repeat(15) } },
    { label: "key length 81", value: { ...base, idempotencyKey: "k".repeat(81) } },
    { label: "key space", value: { ...base, idempotencyKey: "roster save key1" } },
    { label: "key emoji", value: { ...base, idempotencyKey: `${"a".repeat(16)}😀` } },
    { label: "key trailing newline", value: { ...base, idempotencyKey: `${"a".repeat(16)}\n` } },
    { label: "revision 32 emoji code points", value: { ...base, revision: "😀".repeat(32) } },
    { label: "revision 63 mixed code points", value: { ...base, revision: `${"a".repeat(62)}😀` } },
    { label: "seats sparse hole", value: { ...base, seats: sparseSeats } },
    { label: "seats null element", value: { ...base, seats: [null] } },
    { label: "seats count 101", value: { ...base, seats: tooManySeats } },
    { label: "seat id negative zero", value: { ...base, seats: [{ id: -0, group: 1, role: "tank" }] } },
    { label: "seat id float", value: { ...base, seats: [{ id: 1.5, group: 1, role: "tank" }] } },
    { label: "seat id above max safe integer", value: { ...base, seats: [{ id: Number.MAX_SAFE_INTEGER + 1, group: 1, role: "tank" }] } },
    { label: "seat id NaN", value: { ...base, seats: [{ id: Number.NaN, group: 1, role: "tank" }] } },
    { label: "seat group negative zero", value: { ...base, seats: [{ id: 1, group: -0, role: "tank" }] } },
    { label: "seat group float", value: { ...base, seats: [{ id: 1, group: 1.5, role: "tank" }] } },
    { label: "seat group string", value: { ...base, seats: [{ id: 1, group: "1", role: "tank" }] } },
    { label: "seat missing role", value: { ...base, seats: [{ id: 1, group: 1 }] } },
    { label: "seat missing group", value: { ...base, seats: [{ id: 1, role: "tank" }] } },
    { label: "seat missing id", value: { ...base, seats: [{ group: 1, role: "tank" }] } },
    { label: "root proto key", value: protoRoot },
    { label: "seat proto key", value: { ...base, seats: [protoSeat] } },
    { label: "root inherited extra", value: inheritedRoot },
    { label: "root with inherited extra on a null-prototype object", value: indirectRoot },
    { label: "seat with inherited extra on a null-prototype object", value: { ...base, seats: [indirectSeat] } },
    { label: "root inherited required", value: inheritedRootRequired },
    { label: "root date prototype", value: dateProtoRoot },
    { label: "seat inherited extra", value: { ...base, seats: [inheritedSeat] } },
    { label: "seat inherited required", value: { ...base, seats: [inheritedSeatRequired] } },
    { label: "root undefined extra", value: rootUndefExtra },
    { label: "seat undefined extra", value: { ...base, seats: [seatUndefExtra] } },
    { label: "smuggled source", value: { ...base, source: "activity" } },
    { label: "smuggled memberId", value: { ...base, memberId: OFFICER } },
    { label: "smuggled now", value: { ...base, now: NOW } },
  ];

  for (const item of invalidCases) {
    const failed = await run(rosterSave, item.value, unusedServices);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput, item.label);
  }

  assert.equal(authorizeCalls, 0);

  const decodeInput = Schema.decodeUnknownOption(RosterSaveInput, strictFields);
  const symbolRoot = Object.assign({ ...base }, { [Symbol("extra")]: 1 });

  for (const nonJson of [undefined, new Date(), Object.assign(new Date(), base), symbolRoot, { ...base, seats: [undefined] }]) {
    assert.equal(Option.isNone(decodeInput(nonJson)), true);
  }

  const decoded = Schema.decodeUnknownSync(RosterSaveInput, strictFields)(base);

  assert.deepEqual(Schema.encodeSync(RosterSaveInput, strictFields)(decoded), base);
  assert.throws(() => Schema.encodeSync(RosterSaveInput, strictFields)({ ...base, revision: "short" }), { name: "SchemaError" });
  const extraEncoded: RosterSaveInput = Object.assign(Object.create(Object.prototype), base, { extra: 1 });

  assert.throws(() => Schema.encodeSync(RosterSaveInput, strictFields)(extraEncoded), { name: "SchemaError" });

  const decodePayload = Schema.decodeUnknownOption(RosterSavePayload, strictFields);
  const decodeSeat = Schema.decodeUnknownOption(RosterSeat, strictFields);

  const seatCandidates: readonly Schema.Json[] = [
    { id: 1, group: 1, role: "tank" },
    { id: Number.MAX_SAFE_INTEGER, group: 8, role: "ranged" },
    { id: 2, group: null, role: "healer" },
    { id: 3, group: 4, role: "melee" },
    { id: 0, group: 1, role: "tank" },
    { id: -0, group: 1, role: "tank" },
    { id: Number.MAX_SAFE_INTEGER + 1, group: 1, role: "tank" },
    { id: 1.5, group: 1, role: "tank" },
    { id: 1, group: 0, role: "tank" },
    { id: 1, group: 9, role: "tank" },
    { id: 1, group: 1.5, role: "tank" },
    { id: 1, group: 1, role: "dps" },
    { id: 1, group: 1, role: "tank", extra: 1 },
  ];

  assert.deepEqual(seatCandidates.map(candidate => Option.isSome(decodeSeat(candidate))), [
    true, true, true, true, false, false, false, false, false, false, false, false, false,
  ]);

  const groupAt = (index: number) => {
    if (index === 0) return 1;

    if (index === 1) return 8;

    return index === 2 ? null : (index % 8) + 1;
  };

  const maxSeats: Seat[] = Array.from({ length: 100 }, (_, index) => ({
    id: index === 0 ? Number.MAX_SAFE_INTEGER : index + 1,
    group: groupAt(index),
    role: SEAT_ROLES[index % 4] ?? "tank",
  }));

  const maxPlayers: RosterSavePlayer[] = maxSeats.map(item => ({ id: item.id, name: `Player ${item.id}`, blocked: null }));
  const trace: string[] = [];

  const maxRevision = "😀".repeat(64);
  const mixedRevision = `${"a".repeat(63)}😀`;
  const minKey = "A".repeat(16);
  const maxKey = "z-9".repeat(26) + "ab";

  for (const revision of [maxRevision, mixedRevision]) {
    assert.equal(Option.isSome(decodePayload({ revision, seats: maxSeats })), true);
  }

  for (const revision of ["😀".repeat(32), `${"a".repeat(62)}😀`]) {
    assert.equal(Option.isSome(decodePayload({ revision, seats: [{ id: 1, group: 1, role: "tank" }] })), false);
  }

  assert.equal(Option.isSome(decodePayload({ revision: REVISION, seats: tooManySeats })), false);

  assert.equal(isSeatRole("dps"), false);

  let savedProposalId: string | undefined;

  const makeOrderedServices = (expectedRevision: string, raidId: number) => servicesOf(request => {
    trace.push("authorize");

    return Effect.succeed({
      actor: { memberId: OFFICER, canManageRosters: true },
      raid: { id: request.raidId, status: "planned", starts_at: RAID_START },
      prepare: () => {
        trace.push("prepare");

        return Effect.succeed({
          channelId: CHIEF_CHANNEL,
          revision: expectedRevision,
          expectedDraft: savedProposalId === undefined ? null : { id: savedProposalId, seats: [] },
          players: raidId === Number.MAX_SAFE_INTEGER ? maxPlayers : DEFAULT_PLAYERS,
          save: buildRequest => {
            trace.push("save");
            const isExisting = savedProposalId === buildRequest.proposalId;

            savedProposalId = buildRequest.proposalId;

            return Effect.succeed({
              kind: isExisting ? "existing" as const : "created" as const,
              proposal: { id: buildRequest.proposalId, raid_id: request.raidId },
              notify: () => {
                trace.push("notify");

                return Effect.succeed({
                  jobId: `raid-command:roster-proposal:${buildRequest.proposalId}`,
                  notification: isExisting ? "already_queued" as const : "queued" as const,
                });
              },
            });
          },
        });
      },
    });
  });

  const boundary = await run(
    rosterSave,
    { raidId: Number.MAX_SAFE_INTEGER, idempotencyKey: maxKey, revision: maxRevision, seats: maxSeats },
    makeOrderedServices(maxRevision, Number.MAX_SAFE_INTEGER),
  );

  assert.ok(Result.isSuccess(boundary) && boundary.success.outcome === "saved");
  assert.deepEqual(trace, ["authorize", "prepare", "save", "notify"]);

  trace.length = 0;
  savedProposalId = undefined;

  const nullSeatOne: Schema.Json = Object.assign(Object.create(null), { role: "tank", group: 2, id: 1 });
  const nullSeatTwo: Schema.Json = Object.assign(Object.create(null), { group: null, id: 2, role: "ranged" });

  const nullRoot: Schema.Json = Object.assign(Object.create(null), {
    seats: [nullSeatOne, nullSeatTwo],
    revision: mixedRevision,
    idempotencyKey: minKey,
    raidId: 1,
  });

  const first = await run(rosterSave, nullRoot, makeOrderedServices(mixedRevision, 1));
  const replay = await run(rosterSave, { raidId: 1, idempotencyKey: minKey, revision: mixedRevision, seats: [...DEFAULT_SEATS] }, makeOrderedServices(mixedRevision, 1));

  assert.ok(Result.isSuccess(first) && first.success.outcome === "saved");
  assert.ok(Result.isSuccess(replay) && replay.success.outcome === "already_saved");
  assert.equal(replay.success.proposalId, first.success.proposalId);
  assert.equal(replay.success.jobId, first.success.jobId);
  assert.deepEqual(trace, ["authorize", "prepare", "save", "notify", "authorize", "prepare", "save", "notify"]);
});

test("a Discord swap between web lineup read and web save returns 409 and preserves the swapped seats", async t => {
  const h = createHarness();

  t.after(() => h.database.close());
  h.database.exec(`
    INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, raid_group) VALUES
      (1, '${RAIDER}', 1, 'in', '${NOW}', 1),
      (1, '${OFFICER}', 2, 'in', '${NOW}', 1),
      (1, '${OFFICER_TWO}', 3, 'reserve', '${NOW}', NULL);
    UPDATE characters SET role = 'ranged' WHERE id = 3;
  `);

  const initial = await runEffect(h.env, buildRosterProposal({ member_id: OFFICER }, {
    proposalId: "draft-swap-race",
    raidId: 1,
    localDate: "2026-11-11",
    now: NOW,
    expiresAt: AFTER_EXPIRY,
    seats: [
      { character: "Juniper Reed", role: "healer", seat: "main", group: 1 },
      { character: "Brook Vale", role: "ranged", seat: "main", group: 1 },
      { character: "Cedar Moss", role: "ranged", seat: "reserve", group: null },
    ],
  }));

  assert.equal(initial.kind, "created");
  const swapActionId = "swap-race-act";

  assert.equal(await runEffect(h.env, createProposalAction({ member_id: OFFICER }, {
    id: swapActionId,
    proposalId: "draft-swap-race",
    actorId: OFFICER,
    action: "swap",
    payload: "",
    now: NOW,
    expiresAt: AFTER_EXPIRY,
  })), "created");

  const viewResponse = await runEffect(h.env, rosterApi(
    new Request("https://tiger.test/events/api/rosters/1"),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    makeActor(),
    NOW,
    "website",
    async () => undefined,
  ));

  assert.equal(viewResponse?.status, 200);
  const view = Schema.decodeUnknownSync(viewSchema)(await viewResponse?.json());
  let swapped = false;

  h.dbHooks.onBatchBefore = () => {
    if (swapped) return;
    swapped = true;
    h.database.exec(`
      UPDATE raid_roster_proposal_members
      SET seat_kind = CASE WHEN member_id = '${OFFICER}' THEN 'reserve' ELSE 'main' END,
          raid_group = CASE WHEN member_id = '${OFFICER}' THEN NULL ELSE 1 END
      WHERE proposal_id = 'draft-swap-race' AND member_id IN ('${OFFICER}', '${OFFICER_TWO}');
      UPDATE raid_command_actions SET consumed_at = '${NOW}' WHERE id = '${swapActionId}';
    `);
  };

  const payload = {
    revision: view.revision,
    seats: [
      { id: 1, group: 2, role: "healer" },
      { id: 2, group: 2, role: "ranged" },
      { id: 3, group: null, role: "ranged" },
    ],
  };

  const saveResponse = await runEffect(h.env, rosterApi(
    new Request("https://tiger.test/events/api/rosters/1", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "roster-swap-race-key-01" },
      body: JSON.stringify(payload),
    }),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    makeActor(),
    NOW,
    "website",
    async () => payload,
  ));

  assert.equal(saveResponse?.status, 409);
  const saveBody = Schema.decodeUnknownSync(errorSchema)(await saveResponse?.json());

  assert.match(saveBody.error, /changed|reload/iu);
  const proposals = h.database.prepare("SELECT id, status FROM raid_roster_proposals ORDER BY id").all();

  assert.deepEqual(proposals.map(row => ({ id: row["id"], status: row["status"] })), [{ id: "draft-swap-race", status: "draft" }]);
  const swappedSeats = h.database.prepare("SELECT member_id, seat_kind, raid_group FROM raid_roster_proposal_members WHERE proposal_id = 'draft-swap-race' ORDER BY member_id").all();

  assert.deepEqual(swappedSeats.map(row => [row["member_id"], row["seat_kind"], row["raid_group"]]), [
    [RAIDER, "main", 1],
    [OFFICER, "reserve", null],
    [OFFICER_TWO, "main", 1],
  ]);
  assert.equal(h.sent.length, 0);

  const refreshedViewResponse = await runEffect(h.env, rosterApi(
    new Request("https://tiger.test/events/api/rosters/1"),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    makeActor(),
    NOW,
    "website",
    async () => undefined,
  ));

  assert.equal(refreshedViewResponse?.status, 200);
  const refreshedView = Schema.decodeUnknownSync(viewSchema)(await refreshedViewResponse?.json());

  const retryPayload = {
    revision: refreshedView.revision,
    seats: [
      { id: 1, group: 2, role: "healer" },
      { id: 3, group: 2, role: "ranged" },
      { id: 2, group: null, role: "ranged" },
    ],
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const okResponse = await runEffect(h.env, rosterApi(
      new Request("https://tiger.test/events/api/rosters/1", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "roster-swap-race-key-02" },
        body: JSON.stringify(retryPayload),
      }),
      h.env,
      withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
      makeActor(),
      NOW,
      "website",
      async () => retryPayload,
    ));

    assert.equal(okResponse?.status, 200);
  }

  assert.equal(h.database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals WHERE status = 'draft'").get()?.["n"], 1);
  assert.equal(h.sent.length, 1);
});
