import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { applicationStatsAccess } from "../../src/agent-application-stats.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import {
  ApplicationStatsAccess,
  applicationStats,
  applicationStatsContract,
  type ApplicationReads,
  type ApplicationStatsServices,
} from "../../src/capabilities/application-stats.ts";
import { InvalidInput, RequestTime, runEffect, strictFields } from "../../src/capabilities/contract.ts";

import { runCapabilityIn, withFakeOperation } from "../run-effect.ts";
import { botOperationLayer } from "../../src/operation-layer.ts";

const NOW = "2026-11-09T16:00:00.000Z";

const OFFICER = "300000000000000001";

const MEMBER = "300000000000000002";

const FORMER_OFFICER = "300000000000000003";

const SECRET_NAMES = ["Thrallina Brightfist", "Moonwhisper Aelindra", "applicantone", "SomeoneSpecific#1234", "my cousin Gorrik"] as const;

const [CHARACTER, HISTORY_NAME, USERNAME, , COUSIN] = SECRET_NAMES;

let nextId = 1;

function seedRaw(database: DatabaseSync, row: { readonly answers: string; readonly status?: string; readonly archivedAt?: string | null; readonly createdAt?: string }): void {
  const id = nextId++;

  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, archived_at)
    VALUES (?, ?, ?, ?, 'f', 'fallback', 'v1', ?, ?, ?)
  `).run(id, `5000000000000${String(1000 + id)}`, USERNAME, row.answers, row.status ?? "open", row.createdAt ?? "2026-10-20T12:00:00.000Z", row.archivedAt ?? null);
}

function seed(database: DatabaseSync, row: { readonly source: string; readonly status?: "open" | "accepted" | "declined" | "unclaimed" | "awaiting_join"; readonly archived?: boolean; readonly createdAt?: string }): void {
  const answers = { character: CHARACTER, source: row.source, position: "tank", history: `${HISTORY_NAME} raided with ${COUSIN}` };

  seedRaw(database, {
    answers: JSON.stringify(answers),
    status: row.status ?? "open",
    archivedAt: row.archived === true ? "2026-11-01T00:00:00.000Z" : null,
    createdAt: row.createdAt ?? "2026-10-20T12:00:00.000Z",
  });
}

function setup() {
  nextId = 1;
  const opened = openMigratedDatabase();
  const add = opened.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-08-01T00:00:00Z')");

  add.run(OFFICER, "Officer", "officer");
  add.run(MEMBER, "Member", "raider");

  return opened;
}

function unexpected(): never {
  return assert.fail("The action called a read before the required check.");
}

function typedServices(
  officerReads: () => Effect.Effect<ApplicationReads | null>,
  now = NOW,
): Context.Context<ApplicationStatsServices> {
  return Context.make(ApplicationStatsAccess, { officerReads }).pipe(Context.add(RequestTime, { now }));
}

function typedReads(overrides: Partial<ApplicationReads> = {}): Context.Context<ApplicationStatsServices> {
  return typedServices(() => Effect.succeed({
    applications: () => Effect.succeed([]),
    funnel: () => Effect.succeed({ drafts: 0, submitted: 0 }),
    ...overrides,
  }));
}

it.effect("applicationStatsAccess returns only typed status details and the requested answer", () =>
  Effect.gen(function* () {
    const { database, d1 } = yield* Effect.acquireRelease(
      Effect.sync(setup),
      ({ database }) => Effect.sync(() => database.close()),
    );

    database.exec("PRAGMA reverse_unordered_selects = ON");
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, 'Former', 'officer', '[]', '2026-08-01T00:00:00Z', '2026-10-01T00:00:00Z')").run(FORMER_OFFICER);
    seed(database, { source: "other:my cousin Gorrik", createdAt: "2026-10-20T12:00:00.000Z" });
    seedRaw(database, {
      answers: JSON.stringify({ character: CHARACTER, source: "reddit", position: "healer", history: HISTORY_NAME }),
      status: "accepted",
      archivedAt: "2026-11-01T00:00:00.000Z",
      createdAt: "2026-11-02T12:00:00.000Z",
    });

    const storeLayer = botOperationLayer({ DB: d1 });
    const reads = yield* Context.get(applicationStatsAccess(OFFICER, NOW), ApplicationStatsAccess).officerReads().pipe(Effect.provide(storeLayer));

    assert.ok(reads);
    const positions = yield* reads.applications("0000-01-01T00:00:00Z", "position").pipe(Effect.provide(storeLayer));

    assert.deepEqual(positions.toSorted((a, b) => Number(a.archived) - Number(b.archived)), [
      { status: "open", archived: false, answer: "tank" },
      { status: "accepted", archived: true, answer: "healer" },
    ]);

    for (const record of positions) assert.deepEqual(Object.keys(record), ["status", "archived", "answer"]);

    const serialized = JSON.stringify(positions);

    for (const name of SECRET_NAMES) assert.equal(serialized.includes(name), false, name);
    assert.equal(/\d{17,20}/u.test(serialized), false, "no Discord id");
    assert.equal(serialized.includes("Gorrik"), false, "unrequested source text is dropped");
    assert.equal(serialized.includes("2026-11-01"), false, "storage archive timestamp is dropped");

    const teams = yield* reads.applications("0000-01-01T00:00:00Z", "teams").pipe(Effect.provide(storeLayer));

    assert.deepEqual(teams.toSorted((a, b) => Number(a.archived) - Number(b.archived)), [
      { status: "open", archived: false, answer: null },
      { status: "accepted", archived: true, answer: null },
    ]);
    assert.deepEqual(yield* reads.applications("2026-11-01T00:00:00Z", "position").pipe(Effect.provide(storeLayer)), [
      { status: "accepted", archived: true, answer: "healer" },
    ]);

    assert.equal(yield* Context.get(applicationStatsAccess(MEMBER, NOW), ApplicationStatsAccess).officerReads().pipe(Effect.provide(storeLayer)), null);
    assert.equal(yield* Context.get(applicationStatsAccess(FORMER_OFFICER, NOW), ApplicationStatsAccess).officerReads().pipe(Effect.provide(storeLayer)), null);
  }));

it.effect("applicationStatsAccess drops malformed answers without leaking text and rejects unknown status values", () =>
  Effect.gen(function* () {
    const { database, d1 } = yield* Effect.acquireRelease(
      Effect.sync(setup),
      ({ database }) => Effect.sync(() => database.close()),
    );

    database.exec("PRAGMA reverse_unordered_selects = ON");

    for (let index = 0; index < 3; index++) seed(database, { source: "reddit" });
    seedRaw(database, { answers: "{broken SecretMarker" });

    for (const payload of [
      "[\"SecretArray\"]",
      "null",
      "{\"source\": 123}",
      "{\"source\": null}",
      "{\"source\": \"SecretUnknown\", \"extra\": \"1\"}",
      "{\"source\": \"SecretSibling\", \"age\": 30}",
      "{}",
    ]) {
      seedRaw(database, { answers: payload });
    }

    seedRaw(database, { answers: "{\"source\": \"   \"}" });
    seedRaw(database, { answers: "{\"source\": \"  reddit  \"}" });

    const storeLayer = botOperationLayer({ DB: d1 });
    const reads = yield* Context.get(applicationStatsAccess(OFFICER, NOW), ApplicationStatsAccess).officerReads().pipe(Effect.provide(storeLayer));

    assert.ok(reads);
    const records = yield* reads.applications("0000-01-01T00:00:00Z", "source").pipe(Effect.provide(storeLayer));
    const recordsJson = JSON.stringify(records);

    for (const secret of ["SecretMarker", "SecretArray", "SecretUnknown", "SecretSibling"]) {
      assert.equal(recordsJson.includes(secret), false, secret);
    }

    assert.equal(records.filter(record => record.answer === null).length, 8);
    assert.deepEqual(records.flatMap(record => record.answer === null ? [] : [record.answer]).sort(), ["   ", "  reddit  ", "reddit", "reddit", "reddit"]);

    database.exec("PRAGMA ignore_check_constraints = ON");
    seedRaw(database, { answers: "{}", status: "legacy" });
    database.exec("PRAGMA ignore_check_constraints = OFF");

    const exit = yield* Effect.exit(reads.applications("0000-01-01T00:00:00Z", "source").pipe(Effect.provide(storeLayer)));
    assert.ok(Exit.isFailure(exit) && Schema.isSchemaError(Cause.squash(exit.cause)));
  }));

it.effect("applicationStats runEffect stays lazy, refuses denied and invalid calls, and propagates faults", () =>
  Effect.gen(function* () {
    const { database, d1 } = yield* Effect.acquireRelease(
      Effect.sync(setup),
      ({ database }) => Effect.sync(() => database.close()),
    );

    for (let index = 0; index < 3; index++) seed(database, { source: "reddit" });
    const storeLayer = botOperationLayer({ DB: d1 });
    const services = applicationStatsAccess(OFFICER, NOW);
    const adapterResult = yield* Effect.promise(() => runCapabilityIn({ DB: d1 }, applicationStats, {}, services));
    const effectResult = yield* Effect.result(withFakeOperation(runEffect(applicationStats, {}, services).pipe(Effect.provide(storeLayer))));
    assert.deepEqual(effectResult, adapterResult);

    const deniedEffect = yield* Effect.result(withFakeOperation(runEffect(applicationStats, {}, typedServices(() => Effect.succeed(null)))));
    assert.deepEqual(deniedEffect, Result.fail({ error: "Only current officers and the GM can read application counts." }));

    for (const invalid of [{ extra: 1 }, { since: "2026-02-30" }, { requester: OFFICER }, { since: "2026-02-29" }, { question: 0 }, { question: 41 }, { question: 1.5 }, { question: "" }, { question: "x".repeat(41) }, "null"] as const) {
      const refusedEffect = yield* Effect.result(withFakeOperation(runEffect(applicationStats, invalid, typedServices(unexpected))));
      assert.ok(Result.isFailure(refusedEffect) && refusedEffect.failure instanceof InvalidInput && refusedEffect.failure.capability === "application_stats");
    }

    for (const officerFault of [new Error("officer check down"), new LeaseLost("officer lease lost")]) {
      const broken = typedServices(() => Effect.promise(() => Promise.reject(officerFault)));
      const exit = yield* Effect.exit(withFakeOperation(runEffect(applicationStats, {}, broken)));
      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === officerFault);
    }

    for (const fault of [new Error("applications read down"), new LeaseLost("applications lease lost")]) {
      const broken = typedReads({ applications: () => Effect.promise(() => Promise.reject(fault)) });
      const exit = yield* Effect.exit(withFakeOperation(runEffect(applicationStats, {}, broken)));
      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === fault);
    }

    for (const fault of [new Error("funnel read down"), new LeaseLost("funnel lease lost")]) {
      const broken = typedReads({ funnel: () => Effect.promise(() => Promise.reject(fault)) });
      const exit = yield* Effect.exit(withFakeOperation(runEffect(applicationStats, {}, broken)));
      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === fault);
    }

    let officerChecks = 0;
    let readCalls = 0;

    const countedServices = typedServices(() => Effect.sync(() => {
      officerChecks += 1;

      return {
        applications: () => Effect.sync(() => {
          readCalls += 1;

          return [];
        }),
        funnel: () => Effect.sync(() => {
          readCalls += 1;

          return { drafts: 0, submitted: 0 };
        }),
      };
    }));

    const lazy = withFakeOperation(runEffect(applicationStats, {}, countedServices));
    assert.equal(officerChecks, 0);
    assert.equal(readCalls, 0);

    const directEffect = yield* lazy;
    assert.equal(officerChecks, 1);
    assert.equal(readCalls, 2);

    const encodeOutput = Schema.encodeUnknownSync(applicationStatsContract.output, strictFields);
    assert.deepEqual(encodeOutput(directEffect), directEffect);
    assert.throws(() => encodeOutput({ ...directEffect, extra: true }), Schema.isSchemaError);
  }));
