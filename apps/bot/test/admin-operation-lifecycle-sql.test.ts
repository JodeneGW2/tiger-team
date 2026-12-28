import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import type { D1Database } from "@tiger/core/d1-types";
import {
  ADMIN_EFFECT_STATES,
  ADMIN_REQUEST_STATES,
  stepAdminEffect,
  stepAdminRequest,
  type AdminEffectContext,
  type AdminEffectState,
  type AdminRequestContext,
} from "@tiger/core/lifecycle/admin-operation";
import { openMigratedDatabase, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { AdminHttpError, AdminPlanError } from "../src/discord-admin-http.ts";
import { recordedAdminDiscord } from "../src/discord-admin-snapshots.ts";
import { FencedWrite } from "../src/operation-journal.ts";
import { AdminCallStore } from "../src/stores/admin-call-store.ts";
import { AdminPlanStore } from "../src/stores/admin-plan-store.ts";
import { AdminStore } from "../src/stores/admin-store.ts";
import { DiscordAdminSnapshotStore } from "../src/stores/discord-admin-snapshot-store.ts";
import { JournalFenced, OperationJournalStore, prepareRequestFailureEffectStatements } from "../src/stores/operation-journal-store.ts";
import { fixture, keepBatch, NOW, OFFICER, REQUEST, CHANNEL } from "./discord-admin-fixture.ts";
import { applyJob, faultyTransport, LATER } from "./discord-admin-faults.ts";
import { run, runLayer } from "./run-effect.ts";

const MEMBER = "400000000000000002";

const NON_OFFICER = "400000000000000009";

const PREP_CHANNEL = "820000000000000002";

const EXPIRES_PAST = "2026-10-04T02:00:00.000Z";

const EXPIRES_FUTURE = "2026-10-06T02:00:00.000Z";

const RENAME_SNAPSHOT = JSON.stringify({
  kind: "fields",
  path: `/channels/${PREP_CHANNEL}`,
  read: `/channels/${PREP_CHANNEL}`,
  method: "PATCH",
  before: { name: "prep" },
  after: { name: "raid-prep" },
});

const normalizeSql = (sql: string): string => sql.replace(/\s+/gu, " ").trim();

function captureSqlDb(inner: D1Database, captured: string[]): D1Database {
  return {
    ...keepBatch(inner),
    prepare(sql: string) {
      captured.push(normalizeSql(sql));

      return inner.prepare(sql);
    },
  };
}

function seedBaseDb() {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Officer', 'officer', 0, '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Member', 'trial', 0, '[]', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Raider', 'raider', 0, '[]', ?)").run(NON_OFFICER, NOW);
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);
  database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applying', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, EXPIRES_FUTURE);

  return { database, d1 };
}

function setLock(database: DatabaseSync, token: string | null): void {
  database.prepare("UPDATE discord_admin_lock SET token = ?, lease_until = ? WHERE id = 1").run(token, token === null ? 0 : Date.now() + 60_000);
}

interface EffectSeed {
  readonly state: AdminEffectState;
  readonly done: 0 | 1;
  readonly fence: string | null;
  readonly lock?: string | null;
  readonly stepRunning?: boolean;
}

async function withSeededDb(
  runCase: (seeded: { readonly database: DatabaseSync; readonly d1: D1Database }) => Promise<void> | void,
  seed?: EffectSeed,
): Promise<void> {
  const seeded = seedBaseDb();

  try {
    if (seed !== undefined) {
      if (seed.stepRunning === true) {
        seeded.database.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES (?, 0, 'running')").run(REQUEST);
      }

      seeded.database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 0, '{}', ?, ?, ?, 'op', ?)").run(REQUEST, seed.done, seed.state, seed.fence, NOW);

      if (seed.lock !== undefined) setLock(seeded.database, seed.lock);
    }

    await runCase(seeded);
  } finally {
    seeded.database.close();
  }
}

function readEffectRow(database: DatabaseSync, messageId = REQUEST, step = 0, action = 0): { readonly state: string; readonly done: number; readonly fence: string | null } | null {
  const row = database.prepare("SELECT state, done, fence FROM discord_admin_effects WHERE message_id = ? AND step = ? AND action = ?").get(messageId, step, action);

  if (row === undefined) return null;

  return {
    state: String(row["state"]),
    done: Number(row["done"]),
    fence: row["fence"] === null ? null : String(row["fence"]),
  };
}

function readRequestState(database: DatabaseSync, messageId = REQUEST): string | null {
  const row = database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(messageId);

  return row === undefined ? null : String(row["state"]);
}

function expectedEffectRow(
  expected: ReturnType<typeof stepAdminEffect>,
  fallback: { readonly state: string; readonly done: number; readonly fence: string | null } | null,
) {
  return expected === null ? fallback : { state: expected.value, done: expected.context.done, fence: expected.context.fence };
}

function expectedFailureSettlement(state: AdminEffectState, ctx: AdminEffectContext, guardPassed: boolean) {
  const first = stepAdminEffect(state, ctx, { type: "settleFailureUncertain", guardPassed });
  const midState = first === null ? state : first.value;
  const midCtx = first === null ? ctx : first.context;
  const second = stepAdminEffect(midState, midCtx, { type: "settleFailureFailed", guardPassed });
  const endState = second === null ? midState : second.value;
  const endCtx = second === null ? midCtx : second.context;

  return { state: endState, done: endCtx.done, fence: endCtx.fence };
}

describe("admin operation lifecycle SQL differential suite", () => {
  it("matches stepAdminEffect against real SQLite across all effect states, done flags, fences, and lock states", async () => {
    const key = { message: REQUEST, step: 0, action: 0 };

    for (const lockHeld of [false, true]) {
      await withSeededDb(async ({ database, d1 }) => {
        setLock(database, lockHeld ? "tok-a" : "tok-other");
        const exit = await runLayer(OperationJournalStore.layer(d1), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.prepareEntry(key, { snapshot: "{}", writer: { token: "tok-a" }, now: NOW }))));
        const expected = stepAdminEffect("none", { fence: null, done: 0 }, { type: "prepare", token: "tok-a", lockHeld });

        assert.equal(Exit.isSuccess(exit), expected !== null);
        assert.deepEqual(readEffectRow(database), expectedEffectRow(expected, null));
      });
    }

    for (const state of ADMIN_EFFECT_STATES) {
      for (const done of [0, 1] as const) {
        for (const storedFence of ["tok-a", "tok-b", null] as const) {
          const ctx: AdminEffectContext = { fence: storedFence, done };
          const initial = { state, done, fence: storedFence };

          for (const kind of ["complete", "reopen", "closeFailed", "closeUncertain"] as const) {
            await withSeededDb(async ({ database, d1 }) => {
              const expected = stepAdminEffect(state, ctx, { type: kind, fence: "tok-a" });

              if (kind === "complete") {
                const exit = await runLayer(OperationJournalStore.layer(d1), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.completeEntry(key, { snapshot: "{\"ok\":true}", fence: "tok-a", now: LATER }))));
                assert.equal(Exit.isSuccess(exit), expected !== null, `complete(${state}, done=${done}, fence=${String(storedFence)})`);
              } else if (kind === "reopen") {
                await runLayer(OperationJournalStore.layer(d1), Effect.flatMap(OperationJournalStore, s => s.reopenEntry(key, { fence: "tok-a", now: LATER })));
              } else {
                await runLayer(OperationJournalStore.layer(d1), Effect.flatMap(OperationJournalStore, s => s.closeEntry(key, { state: kind === "closeFailed" ? "failed" : "uncertain", fence: "tok-a", now: LATER })));
              }

              assert.deepEqual(readEffectRow(database), expectedEffectRow(expected, initial), kind);
            }, { state, done, fence: storedFence, lock: null });
          }

          for (const guardPassed of [false, true]) {
            const expectedRow = expectedFailureSettlement(state, ctx, guardPassed);

            await withSeededDb(async ({ database, d1 }) => {
              const [uncertainStmt, failedStmt] = prepareRequestFailureEffectStatements(d1, REQUEST, LATER, { sql: guardPassed ? "1" : "0", binds: [] });
              await d1.batch?.([uncertainStmt, failedStmt]);
              assert.deepEqual(readEffectRow(database), expectedRow, `prepareRequestFailureEffectStatements(${state}, done=${done}, guard=${String(guardPassed)})`);
            }, { state, done, fence: storedFence });

            await withSeededDb(async ({ database, d1 }) => {
              await runLayer(AdminCallStore.layer(d1), Effect.flatMap(AdminCallStore, s => s.closeFailedStep({
                messageId: REQUEST,
                step: 0,
                entry: { requestId: REQUEST, step: 0, kind: "change", result: "failed", line: "failed" },
                now: LATER,
                writer: { token: "tok-call" },
              })));

              assert.deepEqual(readEffectRow(database), expectedRow, `closeFailedStep(${state}, done=${done}, lock=${String(guardPassed)})`);
            }, { state, done, fence: storedFence, lock: guardPassed ? "tok-call" : "tok-other" });
          }

          for (const lockHeld of [false, true]) {
            for (const to of ["prepared", "sending"] as const) {
              for (const expectedState of [state, state === "prepared" ? "sending" : "prepared"] as const) {
                for (const expectedFence of [storedFence, storedFence === "tok-a" ? "tok-b" : "tok-a"] as const) {
                  await withSeededDb(async ({ database, d1 }) => {
                    const exit = await runLayer(OperationJournalStore.layer(d1), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.takeEntry(key, {
                      from: { state: expectedState, fence: expectedFence },
                      to,
                      writer: { token: "tok-new" },
                      now: LATER,
                    }))));

                    const expected = stepAdminEffect(state, ctx, {
                      type: to === "prepared" ? "takePrepared" : "takeSending",
                      expectedState,
                      expectedFence,
                      token: "tok-new",
                      lockHeld,
                    });

                    assert.equal(Exit.isSuccess(exit), expected !== null, `takeEntry(${state}, done=${done}, fence=${String(storedFence)}, to=${to})`);
                    assert.deepEqual(readEffectRow(database), expectedEffectRow(expected, initial));
                  }, { state, done, fence: storedFence, lock: lockHeld ? "tok-new" : "tok-other" });
                }
              }
            }

            await withSeededDb(async ({ database, d1 }) => {
              const exit = await runLayer(OperationJournalStore.layer(d1), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.beginSending(key, { writer: { token: "tok-a" }, now: LATER }))));
              const expected = stepAdminEffect(state, ctx, { type: "beginSending", token: "tok-a", lockHeld });

              assert.equal(Exit.isSuccess(exit), expected !== null, `beginSending(${state}, done=${done}, fence=${String(storedFence)}, lock=${String(lockHeld)})`);
              assert.deepEqual(readEffectRow(database), expectedEffectRow(expected, initial));
            }, { state, done, fence: storedFence, lock: lockHeld ? "tok-a" : "tok-other" });

            await withSeededDb(async ({ database, d1 }) => {
              const ok = await runLayer(DiscordAdminSnapshotStore.layer(d1), Effect.flatMap(DiscordAdminSnapshotStore, s => s.upsertPreparedOwnerEffect({
                message: REQUEST,
                step: 0,
                snapshot: "{\"v\":2}",
                writer: { token: "tok-new" },
                now: LATER,
              })));

              const expected = stepAdminEffect(state, ctx, { type: "ownerPrepare", token: "tok-new", lockHeld });
              assert.equal(ok, expected !== null, `ownerPrepare(${state}, done=${done}, lock=${String(lockHeld)})`);
              assert.deepEqual(readEffectRow(database), expectedEffectRow(expected, initial));
            }, { state, done, fence: storedFence, lock: lockHeld ? "tok-new" : "tok-other" });

            await withSeededDb(async ({ database, d1 }) => {
              const result = await runLayer(AdminPlanStore.layer(d1), Effect.flatMap(AdminPlanStore, s => s.commitRosterChange({
                message: REQUEST,
                step: 0,
                writer: { token: "tok-a" },
                updatedAt: LATER,
                change: {
                  kind: "duty",
                  before: { id: MEMBER, rank: "trial", founding: 0, duties: "[]" },
                  duties: '["loot"]',
                },
              })));

              const expected = stepAdminEffect(state, ctx, { type: "ownerCommit", token: "tok-a", stepMarkedDone: lockHeld });
              assert.equal(result === "committed", expected !== null, `ownerCommit(${state}, done=${done}, fence=${String(storedFence)}, lock=${String(lockHeld)})`);
              assert.deepEqual(readEffectRow(database), expectedEffectRow(expected, initial));
            }, { state, done, fence: storedFence, lock: lockHeld ? "tok-a" : "tok-other", stepRunning: true });
          }
        }
      }
    }

    for (const lockHeld of [false, true]) {
      await withSeededDb(async ({ database, d1 }) => {
        setLock(database, lockHeld ? "tok-a" : "tok-other");

        const ok = await runLayer(DiscordAdminSnapshotStore.layer(d1), Effect.flatMap(DiscordAdminSnapshotStore, s => s.upsertPreparedOwnerEffect({
          message: REQUEST,
          step: 0,
          snapshot: "{\"v\":1}",
          writer: { token: "tok-a" },
          now: NOW,
        })));

        const expected = stepAdminEffect("none", { fence: null, done: 0 }, { type: "ownerPrepare", token: "tok-a", lockHeld });
        assert.equal(ok, expected !== null);
        assert.deepEqual(readEffectRow(database), expectedEffectRow(expected, null));
      });
    }
  });

  it("matches stepAdminRequest against real SQLite across all request states, guards, and the cancel trigger", async () => {
    const ORIG = "500000000000000090";
    const OTHER_UNDO = "500000000000000091";

    const seedUndoOrigin = (database: DatabaseSync, otherState?: "applying" | "applied") => {
      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'orig', ?, '2026-10-05')").run(ORIG, OFFICER, CHANNEL, NOW);
      database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applied', ?, ?)").run(ORIG, OFFICER, CHANNEL, NOW, EXPIRES_FUTURE);

      if (otherState !== undefined) {
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'u2', ?, '2026-10-05')").run(OTHER_UNDO, OFFICER, CHANNEL, NOW);
        database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, undo_of, created_at, expires_at) VALUES (?, ?, ?, '{}', ?, ?, ?, ?)").run(OTHER_UNDO, OFFICER, CHANNEL, otherState, ORIG, NOW, EXPIRES_FUTURE);
      }
    };

    for (const requesterIsActiveOfficer of [false, true]) {
      const requester = requesterIsActiveOfficer ? OFFICER : NON_OFFICER;

      await withSeededDb(async ({ database, d1 }) => {
        database.prepare("DELETE FROM discord_admin_requests WHERE message_id = ?").run(REQUEST);
        database.prepare("UPDATE bot_requests SET requester_id = ? WHERE message_id = ?").run(requester, REQUEST);

        await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, s => s.approvePlan({
          messageId: REQUEST,
          requesterId: requester,
          channelId: CHANNEL,
          operation: "{}",
          createdAt: NOW,
          expiresAt: EXPIRES_FUTURE,
        })));

        const inserted = stepAdminRequest("none", { isUndo: false }, { type: "insertPending" });
        assert.ok(inserted !== null);
        const confirmed = stepAdminRequest(inserted.value, inserted.context, { type: "confirm", requesterIsActiveOfficer });
        assert.equal(readRequestState(database), confirmed === null ? inserted.value : confirmed.value);
      });

      for (const isUndo of [false, true]) {
        for (const otherActiveUndo of isUndo ? [false, true] : [false]) {
          await withSeededDb(async ({ database, d1 }) => {
            database.prepare("DELETE FROM discord_admin_requests WHERE message_id = ?").run(REQUEST);

            if (isUndo) {
              seedUndoOrigin(database, otherActiveUndo ? "applying" : undefined);

              await runLayer(AdminCallStore.layer(d1), Effect.flatMap(AdminCallStore, s => s.insertApplyingUndoRequest({
                messageId: REQUEST,
                channelId: CHANNEL,
                operation: "{}",
                now: NOW,
                expiresAt: EXPIRES_FUTURE,
                changeId: ORIG,
                requesterId: requester,
              })));
            } else {
              await runLayer(AdminCallStore.layer(d1), Effect.flatMap(AdminCallStore, s => s.insertApplyingRequest({
                messageId: REQUEST,
                channelId: CHANNEL,
                operation: "{}",
                now: NOW,
                expiresAt: EXPIRES_FUTURE,
                requesterId: requester,
              })));
            }

            const expected = stepAdminRequest("none", { isUndo: false }, { type: "insertApplying", requesterIsActiveOfficer, isUndo, otherActiveUndo });
            assert.equal(readRequestState(database), expected === null ? null : expected.value);
          });
        }
      }
    }

    for (const otherActiveUndo of [false, true]) {
      await withSeededDb(async ({ database, d1 }) => {
        database.prepare("DELETE FROM discord_admin_requests WHERE message_id = ?").run(REQUEST);
        seedUndoOrigin(database, otherActiveUndo ? "applied" : undefined);

        const inserted = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, s => s.insertUndoRequest({
          messageId: REQUEST,
          requesterId: OFFICER,
          channelId: CHANNEL,
          operation: "{}",
          createdAt: NOW,
          expiresAt: EXPIRES_FUTURE,
          undoOf: ORIG,
        })));

        const expected = stepAdminRequest("none", { isUndo: false }, { type: "insertUndo", otherActiveUndo });
        assert.equal(inserted, expected !== null);
        assert.equal(readRequestState(database), expected === null ? null : expected.value);
      });
    }

    for (const state of ADMIN_REQUEST_STATES) {
      for (const isUndo of [false, true]) {
        const ctx: AdminRequestContext = { isUndo };

        const withRequestDb = (
          runCase: (seeded: { readonly database: DatabaseSync; readonly d1: D1Database }) => Promise<void> | void,
          expiresAt = EXPIRES_FUTURE,
          otherUndo?: "applying" | "applied",
        ) => withSeededDb(seeded => {
          if (isUndo) seedUndoOrigin(seeded.database, otherUndo);
          seeded.database.prepare("UPDATE discord_admin_requests SET state = ?, expires_at = ?, undo_of = ? WHERE message_id = ?").run(state, expiresAt, isUndo ? ORIG : null, REQUEST);

          return runCase(seeded);
        });

        for (const expired of [false, true]) {
          await withRequestDb(async ({ database, d1 }) => {
            await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, s => s.expirePendingRequests(NOW)));
            const expected = stepAdminRequest(state, ctx, { type: "expire", expired });
            assert.equal(readRequestState(database), expected === null ? state : expected.value, `expire(${state}, expired=${String(expired)})`);
          }, expired ? EXPIRES_PAST : EXPIRES_FUTURE);
        }

        for (const botRequestCancelled of [false, true]) {
          await withRequestDb(({ database }) => {
            if (botRequestCancelled) {
              database.prepare("UPDATE bot_requests SET state = 'cancelled', cancelled_by = ?, cancelled_at = ? WHERE message_id = ?").run(OFFICER, LATER, REQUEST);
            } else {
              database.prepare("UPDATE bot_requests SET state = 'failed' WHERE message_id = ?").run(REQUEST);
            }

            const expected = stepAdminRequest(state, ctx, { type: "cancel", botRequestCancelled });
            assert.equal(readRequestState(database), expected === null ? state : expected.value, `cancelTrigger(${state}, cancelled=${String(botRequestCancelled)})`);
          });
        }

        await withRequestDb(async ({ database, d1 }) => {
          await runLayer(AdminCallStore.layer(d1), Effect.flatMap(AdminCallStore, s => s.appendRequestOperation(REQUEST, '{"kind":"operations","steps":[]}')));
          const expected = stepAdminRequest(state, ctx, { type: "append" });
          assert.equal(readRequestState(database), expected === null ? state : expected.value, `append(${state}, isUndo=${String(isUndo)})`);
        });

        for (const writerSupplied of [false, true]) {
          for (const lockHeld of writerSupplied ? [false, true] : [false]) {
            await withRequestDb(async ({ database, d1 }) => {
              setLock(database, lockHeld ? "tok-a" : "tok-other");

              const outcome = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, s => s.settleApplied({
                messageId: REQUEST,
                result: "Done",
                now: LATER,
                entries: [],
                writer: writerSupplied ? { token: "tok-a" } : undefined,
              })));

              const expected = stepAdminRequest(state, ctx, { type: "settleApplied", writerSupplied, lockHeld, requireNotUndo: false, otherActiveUndo: false });
              assert.equal(outcome === "completed", expected !== null, `settleApplied(${state}, writer=${String(writerSupplied)}, lock=${String(lockHeld)})`);
              assert.equal(readRequestState(database), expected === null ? state : expected.value);
            });

            await withRequestDb(async ({ database, d1 }) => {
              setLock(database, lockHeld ? "tok-a" : "tok-other");

              const outcome = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, s => s.settleFailed({
                messageId: REQUEST,
                result: "Failed",
                now: LATER,
                writer: writerSupplied ? { token: "tok-a" } : undefined,
                entries: [],
                markFailures: false,
              })));

              const expected = stepAdminRequest(state, ctx, { type: "settleFailed", writerSupplied, lockHeld, requireNotUndo: false });

              assert.equal(outcome === "completed", expected !== null, `settleFailed(${state}, writer=${String(writerSupplied)}, lock=${String(lockHeld)})`);
              assert.equal(readRequestState(database), expected === null ? state : expected.value);
            });
          }
        }

        if (isUndo && state === "failed") {
          await withRequestDb(async ({ database, d1 }) => {
            const outcome = await runLayer(AdminStore.layer(d1), Effect.flatMap(AdminStore, s => s.settleApplied({
              messageId: REQUEST,
              result: "Done",
              now: LATER,
              entries: [],
            })));

            const expected = stepAdminRequest(state, ctx, { type: "settleApplied", writerSupplied: false, lockHeld: false, requireNotUndo: false, otherActiveUndo: true });
            assert.equal(outcome === "completed", expected !== null);
            assert.equal(readRequestState(database), state);
          }, EXPIRES_FUTURE, "applied");
        }

        for (const target of ["applied", "failed"] as const) {
          for (const lockHeld of [false, true]) {
            await withRequestDb(async ({ database, d1 }) => {
              setLock(database, lockHeld ? "tok-a" : "tok-other");

              const ok = await runLayer(AdminCallStore.layer(d1), Effect.flatMap(AdminCallStore, s => s.settleRequest({
                messageId: REQUEST,
                state: target,
                result: "Done",
                now: LATER,
                writer: { token: "tok-a" },
              })));

              const expected = target === "applied"
                ? stepAdminRequest(state, ctx, { type: "settleApplied", writerSupplied: true, lockHeld, requireNotUndo: true, otherActiveUndo: false })
                : stepAdminRequest(state, ctx, { type: "settleFailed", writerSupplied: true, lockHeld, requireNotUndo: true });

              assert.equal(ok, expected !== null, `settleRequest(${state}, target=${target}, isUndo=${String(isUndo)}, lock=${String(lockHeld)})`);
              assert.equal(readRequestState(database), expected === null ? state : expected.value);
            });
          }
        }
      }
    }
  });

  it("keeps normalized SQL text of every derived and moved admin statement identical to base", async () => {
    await withSeededDb(async ({ database, d1 }) => {
      const captured: string[] = [];
      const wrapped = captureSqlDb(d1, captured);
      const key = { message: REQUEST, step: 0, action: 0 };
      const writer = { token: "tok-a" };

      const takeCaptured = async <A>(work: () => Promise<A>): Promise<readonly string[]> => {
        captured.length = 0;
        await work();

        return [...captured];
      };

      const checkSql = async <A>(work: () => Promise<A>, expected: readonly string[]) => {
        assert.deepEqual(await takeCaptured(work), expected);
      };

      setLock(database, "tok-a");

      for (const extraId of ["500000000000000099", "500000000000000098", "500000000000000097"]) {
        database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'extra', ?, '2026-10-05')").run(extraId, OFFICER, CHANNEL, NOW);
      }

      await checkSql(
        () => runLayer(OperationJournalStore.layer(wrapped), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.prepareEntry(key, { snapshot: "{}", writer, now: NOW })))),
        ["INSERT INTO discord_admin_effects (message_id, step, action, snapshot, state, fence, operation_id, updated_at) SELECT ?, ?, ?, ?, 'prepared', ?, ?, ? WHERE EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)"],
      );
      await checkSql(
        () => runLayer(OperationJournalStore.layer(wrapped), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.takeEntry(key, { from: { state: "prepared", fence: "tok-a" }, to: "prepared", writer, now: NOW })))),
        ["UPDATE discord_admin_effects SET state = ?, fence = ?, operation_id = ?, updated_at = ?, snapshot = COALESCE(?, snapshot) WHERE message_id = ? AND step = ? AND action = ? AND done = 0 AND state = ? AND fence IS ? AND EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)"],
      );
      await checkSql(
        () => runLayer(OperationJournalStore.layer(wrapped), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.beginSending(key, { writer, now: NOW })))),
        ["UPDATE discord_admin_effects SET state = 'sending', updated_at = ? WHERE message_id = ? AND step = ? AND action = ? AND state = 'prepared' AND fence = ? AND EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)"],
      );
      await checkSql(
        () => runLayer(OperationJournalStore.layer(wrapped), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.reopenEntry(key, { fence: "tok-a", now: NOW })))),
        ["UPDATE discord_admin_effects SET state = 'prepared', updated_at = ? WHERE message_id = ? AND step = ? AND action = ? AND state = 'sending' AND fence = ?"],
      );
      await runLayer(OperationJournalStore.layer(d1), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.beginSending(key, { writer, now: NOW }))));
      await checkSql(
        () => runLayer(OperationJournalStore.layer(wrapped), Effect.flatMap(OperationJournalStore, s => s.closeEntry(key, { state: "uncertain", fence: "tok-a", now: NOW }))),
        ["UPDATE discord_admin_effects SET state = ?, updated_at = ? WHERE message_id = ? AND step = ? AND action = ? AND state = 'sending' AND fence = ?"],
      );
      await checkSql(
        () => runLayer(OperationJournalStore.layer(wrapped), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.completeEntry(key, { snapshot: "{}", fence: "tok-a", now: NOW })))),
        ["UPDATE discord_admin_effects SET state = 'applied', done = 1, snapshot = ?, updated_at = ? WHERE message_id = ? AND step = ? AND action = ? AND state IN ('sending', 'uncertain') AND fence = ?"],
      );
      await checkSql(
        async () => { prepareRequestFailureEffectStatements(wrapped, REQUEST, NOW, { sql: "1", binds: [] }); },
        [
          "UPDATE discord_admin_effects SET state = 'uncertain', updated_at = ? WHERE done = 0 AND state IN ('sending', 'uncertain') AND message_id = ? AND 1",
          "UPDATE discord_admin_effects SET state = 'failed', updated_at = ? WHERE state = 'prepared' AND message_id = ? AND 1",
        ],
      );
      await checkSql(
        () => runLayer(DiscordAdminSnapshotStore.layer(wrapped), Effect.flatMap(DiscordAdminSnapshotStore, s => s.upsertPreparedOwnerEffect({ message: REQUEST, step: 1, snapshot: "{}", writer, now: NOW }))),
        ["INSERT INTO discord_admin_effects (message_id, step, action, snapshot, state, fence, operation_id, updated_at) SELECT ?, ?, 0, ?, 'prepared', ?, ?, ? WHERE EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?) ON CONFLICT(message_id, step, action) DO UPDATE SET snapshot = excluded.snapshot, state = 'prepared', fence = excluded.fence, updated_at = excluded.updated_at WHERE done = 0"],
      );

      database.prepare("INSERT INTO discord_admin_steps (message_id, step, state) VALUES (?, 1, 'running')").run(REQUEST);

      const ownerCommitSql = await takeCaptured(() => runLayer(AdminPlanStore.layer(wrapped), Effect.flatMap(AdminPlanStore, s => s.commitRosterChange({
        message: REQUEST,
        step: 1,
        writer,
        updatedAt: NOW,
        change: { kind: "duty", before: { id: MEMBER, rank: "trial", founding: 0, duties: "[]" }, duties: '["loot"]' },
      }))));

      assert.equal(ownerCommitSql[2], "UPDATE discord_admin_effects SET state = 'applied', done = 1, updated_at = ? WHERE message_id = ? AND step = ? AND action = 0 AND fence = ? AND changes() = 1");

      const callCloseSql = await takeCaptured(() => runLayer(AdminCallStore.layer(wrapped), Effect.flatMap(AdminCallStore, s => s.closeFailedStep({
        messageId: REQUEST,
        step: 2,
        entry: { requestId: REQUEST, step: 2, kind: "change", result: "failed", line: "failed" },
        now: NOW,
        writer,
      }))));

      assert.deepEqual(callCloseSql.slice(0, 2), [
        "UPDATE discord_admin_effects SET state = 'uncertain', updated_at = ? WHERE message_id = ? AND step = ? AND done = 0 AND state IN ('sending', 'uncertain') AND EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)",
        "UPDATE discord_admin_effects SET state = 'failed', updated_at = ? WHERE message_id = ? AND step = ? AND state = 'prepared' AND EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)",
      ]);

      await checkSql(
        () => runLayer(AdminCallStore.layer(wrapped), Effect.flatMap(AdminCallStore, s => s.insertApplyingRequest({ messageId: "500000000000000099", channelId: CHANNEL, operation: "{}", now: NOW, expiresAt: EXPIRES_FUTURE, requesterId: OFFICER }))),
        ["INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, confirmed_by, decided_at) SELECT ?, id, ?, ?, ?, ?, 'applying', id, ? FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')"],
      );
      await checkSql(
        () => runLayer(AdminCallStore.layer(wrapped), Effect.flatMap(AdminCallStore, s => s.appendRequestOperation(REQUEST, "{}"))),
        ["UPDATE discord_admin_requests SET operation = ?, state = 'applying' WHERE message_id = ? AND state IN ('applying', 'applied', 'failed') AND undo_of IS NULL"],
      );
      await checkSql(
        () => runLayer(AdminCallStore.layer(wrapped), Effect.flatMap(AdminCallStore, s => s.readApplyingOperation(REQUEST))),
        ["SELECT operation FROM discord_admin_requests WHERE message_id = ? AND state = 'applying'"],
      );
      await checkSql(
        () => runLayer(AdminCallStore.layer(wrapped), Effect.flatMap(AdminCallStore, s => s.settleRequest({ messageId: REQUEST, state: "applied", result: "Done", now: NOW, writer }))),
        ["UPDATE discord_admin_requests SET state = ?, result = ?, completed_at = ? WHERE message_id = ? AND state = 'applying' AND undo_of IS NULL AND EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)"],
      );
      await checkSql(
        () => runLayer(AdminCallStore.layer(wrapped), Effect.flatMap(AdminCallStore, s => s.hasOpenStepEffect(REQUEST, 0))),
        ["SELECT 1 FROM discord_admin_effects WHERE message_id = ? AND step = ? AND done = 0 AND state IN ('sending', 'uncertain') LIMIT 1"],
      );
      await checkSql(
        () => runLayer(AdminCallStore.layer(wrapped), Effect.flatMap(AdminCallStore, s => s.insertApplyingUndoRequest({ messageId: "500000000000000098", channelId: CHANNEL, operation: "{}", now: NOW, expiresAt: EXPIRES_FUTURE, changeId: REQUEST, requesterId: OFFICER }))),
        ["INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, confirmed_by, decided_at, undo_of) SELECT ?, id, ?, ?, ?, ?, 'applying', id, ?, ? FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.approvePlan({ messageId: REQUEST, requesterId: OFFICER, channelId: CHANNEL, operation: "{}", createdAt: NOW, expiresAt: EXPIRES_FUTURE }))),
        [
          "INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
          "UPDATE discord_admin_requests SET state = 'applying', confirmed_by = requester_id, decided_at = ? WHERE message_id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM members WHERE id = requester_id AND left_at IS NULL AND rank IN ('gm', 'officer'))",
        ],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.insertUndoRequest({ messageId: "500000000000000097", requesterId: OFFICER, channelId: CHANNEL, operation: "{}", createdAt: NOW, expiresAt: EXPIRES_FUTURE, undoOf: REQUEST }))),
        ["INSERT OR IGNORE INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, confirmed_by, decided_at, undo_of) VALUES (?, ?, ?, ?, ?, ?, 'applying', ?, ?, ?)"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.settleApplied({ messageId: REQUEST, result: "Done", now: NOW, entries: [] }))),
        ["UPDATE discord_admin_requests SET state = 'applied', result = ?, completed_at = ? WHERE message_id = ? AND state = 'applying'"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.settleApplied({ messageId: REQUEST, result: "Done", now: NOW, entries: [], writer }))),
        ["UPDATE discord_admin_requests SET state = 'applied', result = ?, completed_at = ? WHERE message_id = ? AND state = 'applying' AND EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.settleFailed({ messageId: REQUEST, result: "Failed", now: NOW, writer, entries: [], markFailures: false }))),
        ["UPDATE discord_admin_requests SET state = 'failed', result = ?, completed_at = ? WHERE message_id = ? AND state = 'applying' AND EXISTS (SELECT 1 FROM discord_admin_lock WHERE id = 1 AND token = ?)"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.settleFailed({ messageId: REQUEST, result: "Failed", now: NOW, entries: [], markFailures: false }))),
        ["UPDATE discord_admin_requests SET state = 'failed', result = ?, completed_at = ? WHERE message_id = ? AND state = 'applying' AND 1"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.expirePendingRequests(NOW))),
        ["UPDATE discord_admin_requests SET state = 'expired', result = 'Expired after 24 hours.', decided_at = ? WHERE state = 'pending' AND expires_at <= ?"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.listEndedUndoControlIds(null, NOW))),
        ["SELECT a.message_id FROM discord_admin_requests a WHERE a.state = 'applied' AND a.undo_of IS NULL AND (? IS NULL OR a.message_id = ?) AND EXISTS (SELECT 1 FROM discord_admin_effects e WHERE e.message_id = a.message_id AND e.done = 1 AND json_extract(e.snapshot, '$.kind') <> 'irreversible') AND (a.completed_at <= ? OR NOT EXISTS ( SELECT 1 FROM discord_admin_effects e WHERE e.message_id = a.message_id AND e.done = 1 AND json_extract(e.snapshot, '$.kind') <> 'irreversible' AND NOT EXISTS (SELECT 1 FROM discord_admin_undo_effects u JOIN discord_admin_requests r ON r.message_id = u.message_id WHERE r.undo_of = a.message_id AND r.state = 'applied' AND u.step = e.step AND u.action = e.action AND u.state = 'done'))) AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = 'discord-admin-controls:' || a.message_id AND j.state IN ('done', 'failed')) LIMIT 50"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.listPendingDeliveryRequests(CHANNEL))),
        ["SELECT * FROM discord_admin_requests WHERE state NOT IN ('pending', 'cancelled') AND (reply_job_id IS NULL OR (? IS NOT NULL AND log_job_id IS NULL AND completed_at IS NOT NULL AND state IN ('applied', 'failed')))"],
      );
      await checkSql(
        () => runLayer(AdminStore.layer(wrapped), Effect.flatMap(AdminStore, s => s.listLegacyAdminLogRecovery())),
        ["SELECT l.id AS log_id, l.updated_at AS log_updated_at, p.id AS post_id, p.kind AS post_kind, p.state AS post_state, p.result_ref AS post_result_ref FROM discord_admin_requests r LEFT JOIN jobs l ON l.id = COALESCE(r.log_job_id, 'discord-admin-log:' || r.message_id) LEFT JOIN jobs p ON p.id = COALESCE(r.log_job_id, 'discord-admin-log:' || r.message_id) || ':post' WHERE r.state IN ('applied', 'failed') AND r.completed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audit_outbox a WHERE a.request_id = r.message_id) AND ( (p.id IS NOT NULL AND p.kind = 'raid_command_post' AND p.state = 'failed' AND (p.result_ref IS NULL OR length(p.result_ref) = 0)) OR (p.id IS NULL AND l.id IS NOT NULL AND l.state IN ('created', 'enqueued', 'running', 'posting')) ) ORDER BY r.completed_at, r.message_id LIMIT 50"],
      );
    });
  });

  it("documents pre-182 NULL effect state SQL behavior and migration 182 NOT NULL backfill", async () => {
    const database = new DatabaseSync(":memory:");

    try {
      const directory = new URL("../../../packages/core/migrations/", import.meta.url);

      for (const file of readdirSync(directory).filter(name => name.endsWith(".sql") && name < "182").sort()) {
        database.exec(readFileSync(new URL(file, directory), "utf8"));
      }

      const d1 = new SqliteD1(database);
      database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Officer', 'officer', 0, '[]', ?)").run(OFFICER, NOW);
      database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);
      database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applying', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, EXPIRES_FUTURE);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done) VALUES (?, 0, 0, '{}', 0)").run(REQUEST);
      database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done) VALUES (?, 1, 0, '{}', 1)").run(REQUEST);
      setLock(database, "tok-a");

      const key = { message: REQUEST, step: 0, action: 0 };

      const beginExit = await runLayer(OperationJournalStore.layer(d1), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.beginSending(key, { writer: { token: "tok-a" }, now: LATER }))));

      assert.equal(Exit.isFailure(beginExit), true);

      if (Exit.isFailure(beginExit)) {
        const error = Cause.findErrorOption(beginExit.cause);
        assert.equal(Option.isSome(error), true);

        if (Option.isSome(error)) {
          assert.ok(error.value instanceof JournalFenced);
          assert.equal(error.value.operation, "operation-journal.beginSending");
          assert.deepEqual(error.value.key, key);
        }
      }

      const completeExit = await runLayer(OperationJournalStore.layer(d1), Effect.exit(Effect.flatMap(OperationJournalStore, s => s.completeEntry(key, { snapshot: "{}", fence: "tok-a", now: LATER }))));

      assert.equal(Exit.isFailure(completeExit), true);

      if (Exit.isFailure(completeExit)) {
        const error = Cause.findErrorOption(completeExit.cause);
        assert.equal(Option.isSome(error), true);

        if (Option.isSome(error)) {
          assert.ok(error.value instanceof JournalFenced);
          assert.equal(error.value.operation, "operation-journal.completeEntry");
          assert.deepEqual(error.value.key, key);
        }
      }

      const [uncertainStmt, failedStmt] = prepareRequestFailureEffectStatements(d1, REQUEST, LATER, { sql: "1", binds: [] });
      await d1.batch?.([uncertainStmt, failedStmt]);

      assert.equal(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 0").get(REQUEST)?.["state"], null);
      assert.equal(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1").get(REQUEST)?.["state"], null);

      database.exec(readFileSync(new URL("182_backfill_operation_journal_state.sql", directory), "utf8"));

      assert.equal(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 0").get(REQUEST)?.["state"], "sending");
      assert.equal(database.prepare("SELECT state FROM discord_admin_effects WHERE message_id = ? AND step = 1").get(REQUEST)?.["state"], "applied");
      assert.throws(() => database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done) VALUES (?, 2, 0, '{}', 0)").run(REQUEST), /NOT NULL/u);
    } finally {
      database.close();
    }
  });

  it("matches exact interleaved journal and Discord call order across scripted recordedAdminDiscord and resolveOpen runs", async () => {
    const classifySql = (sql: string): string | null => {
      const text = normalizeSql(sql);

      if (text.startsWith("SELECT snapshot, state, fence FROM discord_admin_effects")) return "journal:readEntry";

      if (text.startsWith("INSERT INTO discord_admin_effects")) return "journal:prepareEntry";

      if (text.startsWith("UPDATE discord_admin_effects SET state = ?, fence =")) return "journal:takeEntry";

      if (text.startsWith("UPDATE discord_admin_effects SET state = 'sending'")) return "journal:beginSending";

      if (text.startsWith("UPDATE discord_admin_effects SET state = 'applied', done = 1, snapshot =")) return "journal:completeEntry";

      if (text.startsWith("UPDATE discord_admin_effects SET state = 'prepared', updated_at =")) return "journal:reopenEntry";

      if (text.startsWith("UPDATE discord_admin_effects SET state = ?, updated_at =")) return "journal:closeEntry";

      if (text.startsWith("SELECT 1 AS held FROM discord_admin_lock")) return "journal:writerHolds";

      return null;
    };

    const normalizePath = (rawUrl: string): string => {
      const url = new URL(rawUrl);

      return url.pathname
        .replace(/^\/api\/v\d+/u, "")
        .replace(PROD_VARS.DISCORD_GUILD_ID, ":guild")
        .replace(PREP_CHANNEL, ":prep")
        .replace(/\/\d{17,20}/gu, "/:id")
        + (url.searchParams.has("action_type") ? `?action_type=${url.searchParams.get("action_type")}` : "");
    };

    const traceCall = async (
      scenario: (f: ReturnType<typeof fixture>, tracedDb: D1Database, tracedTransport: typeof fetch) => Promise<void>,
      operation: Parameters<typeof fixture>[0] = { response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } },
    ): Promise<readonly string[]> => {
      const f = fixture(operation);
      const events: string[] = [];

      const tracedDb: D1Database = {
        ...keepBatch(f.env.DB),
        prepare(sql: string) {
          const label = classifySql(sql);

          if (label !== null) events.push(label);

          return f.env.DB.prepare(sql);
        },
      };

      const tracedTransport: typeof fetch = async (input, init) => {
        const rawUrl = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        events.push(`discord:${method} ${normalizePath(rawUrl)}`);

        return f.transport(input, init);
      };

      try {
        await scenario(f, tracedDb, tracedTransport);

        return events;
      } finally {
        f.close();
      }
    };

    const seedDirect = (
      f: ReturnType<typeof fixture>,
      options: { readonly token?: string; readonly effect?: { readonly state: AdminEffectState; readonly done?: 0 | 1; readonly fence?: string; readonly snapshot?: string; readonly opId?: string } } = {},
    ) => {
      f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Officer', ?, 'test', ?, '2026-10-05')").run(REQUEST, OFFICER, CHANNEL, NOW);
      f.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, '{}', 'applying', ?, ?)").run(REQUEST, OFFICER, CHANNEL, NOW, EXPIRES_FUTURE);
      setLock(f.database, options.token ?? "tok-a");

      if (options.effect !== undefined) {
        f.database.prepare("INSERT INTO discord_admin_effects (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at) VALUES (?, 0, 0, ?, ?, ?, ?, ?, ?)").run(
          REQUEST,
          options.effect.snapshot ?? RENAME_SNAPSHOT,
          options.effect.done ?? 0,
          options.effect.state,
          options.effect.fence ?? "tok-a",
          options.effect.opId ?? "op",
          NOW,
        );
      }
    };

    const runRecorded = (
      env: ReturnType<typeof fixture>["env"],
      transport: typeof fetch,
      path: string,
      method: string,
      body?: Record<string, string | number>,
      token = "tok-a",
    ) => run(env, Effect.exit(recordedAdminDiscord(
      env,
      withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
      { message: REQUEST, index: 0, action: 0, writer: { token } },
      path,
      method,
      body,
    )));

    const assertFailureCause = (exit: Exit.Exit<Response, { readonly cause: unknown }>, check: (cause: unknown) => boolean) => {
      assert.equal(Exit.isFailure(exit), true);

      if (Exit.isFailure(exit)) {
        const err = Cause.findErrorOption(exit.cause);
        assert.equal(Option.isSome(err) && check(err.value.cause), true);
      }
    };

    const assertRenameSuccessTrace = async (
      seed: Parameters<typeof seedDirect>[1],
      expected: readonly string[],
      prePatchName?: string,
    ) => {
      const trace = await traceCall(async (f, tracedDb, tracedTransport) => {
        seedDirect(f, seed);

        if (prePatchName !== undefined) {
          await f.transport(`https://discord.com/api/v10/channels/${PREP_CHANNEL}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: prePatchName }) });
        }

        const exit = await runRecorded({ ...f.env, DB: tracedDb }, tracedTransport, `/channels/${PREP_CHANNEL}`, "PATCH", { name: "raid-prep" }, seed?.token ?? "tok-a");
        assert.equal(Exit.isSuccess(exit), true);
      });

      assert.deepEqual(trace, expected);
    };

    await assertRenameSuccessTrace({}, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:prepareEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "discord:PATCH /channels/:prep",
      "journal:completeEntry",
    ]);

    await assertRenameSuccessTrace({ effect: { state: "applied", done: 1, fence: "tok-old" } }, ["journal:readEntry"]);

    await assertRenameSuccessTrace({ token: "tok-b", effect: { state: "failed" } }, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:takeEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "discord:PATCH /channels/:prep",
      "journal:completeEntry",
    ]);

    await assertRenameSuccessTrace({ token: "tok-b", effect: { state: "prepared" } }, [
      "journal:readEntry",
      "journal:takeEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "discord:PATCH /channels/:prep",
      "journal:completeEntry",
    ]);

    await assertRenameSuccessTrace({ token: "tok-b", effect: { state: "sending" } }, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:takeEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "discord:PATCH /channels/:prep",
      "journal:completeEntry",
    ]);

    await assertRenameSuccessTrace({ token: "tok-b", effect: { state: "sending" } }, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:takeEntry",
      "journal:completeEntry",
    ], "raid-prep");

    const takeoverSendingDiverged = await traceCall(async (f, tracedDb, tracedTransport) => {
      seedDirect(f, { token: "tok-b", effect: { state: "sending" } });
      await f.transport(`https://discord.com/api/v10/channels/${PREP_CHANNEL}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "someone-else" }) });
      const exit = await runRecorded({ ...f.env, DB: tracedDb }, tracedTransport, `/channels/${PREP_CHANNEL}`, "PATCH", { name: "raid-prep" }, "tok-b");
      assertFailureCause(exit, cause => cause instanceof AdminPlanError && cause.code === "unknown_result");
    });

    assert.deepEqual(takeoverSendingDiverged, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:takeEntry",
      "journal:closeEntry",
    ]);

    const takeoverCreateAdopted = await traceCall(async (f, tracedDb, tracedTransport) => {
      await f.mention();
      const lost = faultyTransport(f.transport, [{ when: (method, url) => method === "POST" && url.endsWith("/channels"), mode: "after" }]);
      await assert.rejects(applyJob(f, lost.transport));
      await applyJob(f, tracedTransport, LATER, REQUEST, { ...f.env, DB: tracedDb });
    }, { response: { kind: "channel_create", name: "raid-notes", type: "text" } });

    assert.deepEqual(
      takeoverCreateAdopted.filter(item =>
        item.startsWith("journal:")
        || item.includes("/audit-logs")
        || item === "discord:GET /channels/:id"
        || item.includes("POST /guilds/:guild/channels")),
      [
        "journal:readEntry",
        "discord:GET /guilds/:guild/audit-logs?action_type=10",
        "discord:GET /channels/:id",
        "journal:takeEntry",
        "journal:completeEntry",
      ],
    );

    const takeoverCreateMissing = await traceCall(async (f, tracedDb, tracedTransport) => {
      const snap = JSON.stringify({ kind: "create", channel: true, path: `/guilds/${PROD_VARS.DISCORD_GUILD_ID}/channels`, read: `/guilds/${PROD_VARS.DISCORD_GUILD_ID}/channels`, method: "POST", before: null, after: { name: "raid-notes", type: 0, parent_id: null, topic: null, nsfw: false, permission_overwrites: null }, requested: ["name", "type"] });
      seedDirect(f, { token: "tok-b", effect: { state: "sending", snapshot: snap, opId: `${REQUEST}.0.0` } });
      const exit = await runRecorded({ ...f.env, DB: tracedDb }, tracedTransport, `/guilds/${PROD_VARS.DISCORD_GUILD_ID}/channels`, "POST", { name: "raid-notes", type: 0 }, "tok-b");
      assert.equal(Exit.isFailure(exit), true);
      assert.equal(readEffectRow(f.database)?.state, "uncertain");
    }, { response: { kind: "channel_create", name: "raid-notes", type: "text" } });

    assert.deepEqual(takeoverCreateMissing, [
      "journal:readEntry",
      "discord:GET /guilds/:guild/audit-logs?action_type=10",
      "journal:takeEntry",
      "journal:closeEntry",
    ]);

    const takeoverIrreversible = await traceCall(async (f, tracedDb, tracedTransport) => {
      const snap = JSON.stringify({ kind: "irreversible", path: `/channels/${PREP_CHANNEL}`, read: `/channels/${PREP_CHANNEL}`, method: "DELETE", before: null, after: {} });
      seedDirect(f, { token: "tok-b", effect: { state: "sending", snapshot: snap } });
      const exit = await runRecorded({ ...f.env, DB: tracedDb }, tracedTransport, `/channels/${PREP_CHANNEL}`, "DELETE", undefined, "tok-b");
      assert.equal(Exit.isSuccess(exit), true);
    });

    assert.deepEqual(takeoverIrreversible, [
      "journal:readEntry",
      "journal:takeEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "discord:DELETE /channels/:prep",
      "journal:completeEntry",
    ]);

    const refusedLockHeld = await traceCall(async (f, tracedDb, tracedTransport) => {
      seedDirect(f);

      const refusing: typeof fetch = async (input, init) => (init?.method ?? "GET") === "PATCH"
        ? new Response(JSON.stringify({ code: 50013 }), { status: 403 })
        : tracedTransport(input, init);

      const exit = await runRecorded({ ...f.env, DB: tracedDb }, refusing, `/channels/${PREP_CHANNEL}`, "PATCH", { name: "raid-prep" }, "tok-a");
      assertFailureCause(exit, cause => cause instanceof AdminHttpError && cause.status === 403);
      assert.equal(readEffectRow(f.database)?.state, "failed");
    });

    assert.deepEqual(refusedLockHeld, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:prepareEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "journal:closeEntry",
      "journal:writerHolds",
    ]);

    const refusedLockLost = await traceCall(async (f, tracedDb, tracedTransport) => {
      seedDirect(f);

      const refusingAfterSteal: typeof fetch = async (input, init) => {
        if ((init?.method ?? "GET") === "PATCH") {
          setLock(f.database, "tok-b");

          return new Response(JSON.stringify({ code: 50013 }), { status: 403 });
        }

        return tracedTransport(input, init);
      };

      const exit = await runRecorded({ ...f.env, DB: tracedDb }, refusingAfterSteal, `/channels/${PREP_CHANNEL}`, "PATCH", { name: "raid-prep" }, "tok-a");
      assertFailureCause(exit, cause => cause instanceof FencedWrite);
      assert.equal(readEffectRow(f.database)?.state, "failed");
    });

    assert.deepEqual(refusedLockLost, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:prepareEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "journal:closeEntry",
      "journal:writerHolds",
    ]);

    const fencedBeforeSend = await traceCall(async (f, tracedDb, tracedTransport) => {
      seedDirect(f);

      const stealOnHoldCheck: D1Database = {
        ...keepBatch(tracedDb),
        prepare(sql: string) {
          if (normalizeSql(sql).startsWith("SELECT 1 AS held FROM discord_admin_lock")) {
            setLock(f.database, "tok-b");
          }

          return tracedDb.prepare(sql);
        },
      };

      const exit = await runRecorded({ ...f.env, DB: stealOnHoldCheck }, tracedTransport, `/channels/${PREP_CHANNEL}`, "PATCH", { name: "raid-prep" }, "tok-a");
      assertFailureCause(exit, cause => cause instanceof FencedWrite);
      assert.equal(readEffectRow(f.database)?.state, "prepared");
    });

    assert.deepEqual(fencedBeforeSend, [
      "journal:readEntry",
      "discord:GET /channels/:prep",
      "journal:prepareEntry",
      "journal:beginSending",
      "journal:writerHolds",
      "journal:reopenEntry",
    ]);
  });
});
