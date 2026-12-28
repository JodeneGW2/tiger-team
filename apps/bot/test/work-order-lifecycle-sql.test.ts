import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Effect from "effect/Effect";
import {
  WORK_ORDER_ACTORS,
  WORK_ORDER_EVENTS,
  WORK_ORDER_INITIAL_STATE,
  WORK_ORDER_STATES,
  step,
  type WorkOrderActor,
  type WorkOrderState,
} from "@tiger/core/lifecycle/work-order";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import {
  WorkOrderStore,
  type ActionRefusal,
  type WorkOrderAction,
} from "../src/stores/work-order-store.ts";
import { run } from "./run-effect.ts";

const REQUESTER = "100000000000000001";

const CRAFTER = "100000000000000002";

const OTHER = "100000000000000003";

const CREATED_AT = "2026-12-10T12:00:00.000Z";

const BEFORE_EXPIRY = "2026-12-15T12:00:00.000Z";

const EXPIRES_AT = "2026-12-17T12:00:00.000Z";

const NOW_SECONDS = Math.floor(Date.parse(BEFORE_EXPIRY) / 1000);

const ACTOR_IDS: Readonly<Record<WorkOrderActor, string>> = {
  requester: REQUESTER,
  crafter: CRAFTER,
  other: OTHER,
};

function seedMembersAndCatalog(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'raider', ?), (?, 'Beta', 'raider', ?), (?, 'Gamma', 'raider', ?)")
    .run(REQUESTER, CREATED_AT, CRAFTER, CREATED_AT, OTHER, CREATED_AT);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Al', 'Pha', 'Warrior', 'Fury', 'melee', 1)")
    .run(REQUESTER);
  database.prepare("INSERT INTO addon_character_crafts (character_id, profession, skill, max_skill, recipes_scanned_at, updated_at) VALUES (1, 'tailoring', 300, 300, ?, ?)")
    .run(NOW_SECONDS, BEFORE_EXPIRY);
  database.prepare("INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id) VALUES (1, 'tailoring', '18405', 'Stitch Runecloth Bag', 'Runecloth Bag', 14046, 18405)")
    .run();
}

function seedOrder(
  database: ReturnType<typeof openMigratedDatabase>["database"],
  orderId: string,
  requestKey: string,
  state: WorkOrderState,
  options?: {
    readonly crafterId?: string | null;
    readonly targetMemberId?: string | null;
    readonly expiresAt?: string;
  },
): void {
  const defaultCrafter = state === "claimed" || state === "ready" || state === "completed" ? CRAFTER : null;
  const crafterId = options?.crafterId !== undefined ? options.crafterId : defaultCrafter;
  const claimedAt = crafterId !== null ? CREATED_AT : null;
  const readyAt = state === "ready" || state === "completed" ? CREATED_AT : null;
  const closedAt = state === "completed" || state === "cancelled" || state === "expired" ? CREATED_AT : null;

  database.prepare(`INSERT INTO guild_work_orders
    (id, request_key, requester_id, target_member_id, crafter_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id,
      quantity, materials, note, state, created_at, updated_at, claimed_at, ready_at, closed_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'tailoring', '18405', 'Stitch Runecloth Bag', 'Runecloth Bag', 14046, 18405,
      1, 'have', NULL, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      orderId,
      requestKey,
      REQUESTER,
      options?.targetMemberId ?? null,
      crafterId,
      state,
      CREATED_AT,
      CREATED_AT,
      claimedAt,
      readyAt,
      closedAt,
      options?.expiresAt ?? EXPIRES_AT,
    );
}

function expectedBaseRefusal(
  state: WorkOrderState,
  action: WorkOrderAction,
  by: WorkOrderActor,
  expired: boolean,
  hasCrafter: boolean,
): ActionRefusal {
  if (action === "claim" && by === "requester") return "cannot_claim_own";

  if ((action === "ready" || action === "release") && (!hasCrafter || by !== "crafter")) return "not_the_crafter";

  if ((action === "complete" || action === "cancel") && by !== "requester") return "not_the_requester";

  if ((state === "open" || state === "claimed") && expired) return "stale";

  if (action === "claim" && state === "claimed") return "already_claimed";

  return "wrong_state";
}

describe("work-order SQL differential against lifecycle machine", () => {
  it("matches WorkOrderStore SQL transitions across all 6 states, 6 events, 3 actors, and expiry flags", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    seedMembersAndCatalog(database);

    let seq = 0;
    let checked = 0;

    for (const withCommandId of [false, true] as const) {
      for (const state of WORK_ORDER_STATES) {
        for (const eventType of WORK_ORDER_EVENTS) {
          for (const by of WORK_ORDER_ACTORS) {
            for (const expired of [false, true] as const) {
              if (eventType === "expire" && withCommandId) continue;

              seq += 1;
              const orderId = `wo_${String(seq).padStart(32, "0")}`;
              const requestKey = `addon:${REQUESTER}:diff-${seq}`;
              const now = expired ? EXPIRES_AT : BEFORE_EXPIRY;
              const label = `${state} + ${eventType} (by=${by}, expired=${String(expired)}, cmd=${String(withCommandId)})`;

              database.prepare("DELETE FROM guild_work_order_actions").run();
              database.prepare("DELETE FROM guild_work_orders").run();
              seedOrder(database, orderId, requestKey, state);

              const expectedFromMachine = step(state, { type: eventType, by, expired });

              if (eventType === "expire") {
                const changes = await run(d1, Effect.flatMap(WorkOrderStore, store => store.expireOrders(now)));
                const row = database.prepare("SELECT state, closed_at FROM guild_work_orders WHERE id = ?").get(orderId);

                if (expectedFromMachine !== null) {
                  assert.equal(changes, 1, label);
                  assert.equal(row?.["state"], expectedFromMachine, label);
                  assert.equal(row?.["closed_at"], now, label);
                } else {
                  assert.equal(changes, 0, label);
                  assert.equal(row?.["state"], state, label);
                }

                checked += 1;
                continue;
              }

              const memberId = ACTOR_IDS[by];
              const commandId = withCommandId ? `cmd-diff-${seq}` : undefined;

              const result = await run(
                d1,
                Effect.flatMap(WorkOrderStore, store => store.action(eventType, { orderId, memberId, now, commandId })),
              );

              const row = database.prepare("SELECT state, crafter_id, claimed_at, ready_at, closed_at FROM guild_work_orders WHERE id = ?").get(orderId);

              if (expectedFromMachine !== null) {
                assert.equal(result.outcome, "ok", label);

                if (result.outcome !== "ok") assert.fail(label);
                assert.equal(result.order.state, expectedFromMachine, label);
                assert.equal(row?.["state"], expectedFromMachine, label);

                if (eventType === "claim") {
                  assert.equal(row?.["crafter_id"], memberId, label);
                  assert.equal(row?.["claimed_at"], now, label);
                } else if (eventType === "ready") {
                  assert.equal(row?.["crafter_id"], CRAFTER, label);
                  assert.equal(row?.["ready_at"], now, label);
                } else if (eventType === "complete" || eventType === "cancel") {
                  assert.equal(row?.["closed_at"], now, label);
                } else if (eventType === "release") {
                  assert.equal(row?.["crafter_id"], null, label);
                  assert.equal(row?.["claimed_at"], null, label);
                }
              } else {
                const hasCrafter = state === "claimed" || state === "ready" || state === "completed";
                const expectedReason = expectedBaseRefusal(state, eventType, by, expired, hasCrafter);

                assert.equal(result.outcome, "refused", label);

                if (result.outcome !== "refused") assert.fail(label);
                assert.equal(result.reason, expectedReason, label);
                assert.equal(row?.["state"], state, label);
              }

              checked += 1;
            }
          }
        }
      }
    }

    assert.equal(checked, 6 * 5 * 3 * 2 * 2 + 6 * 3 * 2);
  });

  it("refuses transitions on cancelled and expired orders that previously had a crafter", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    seedMembersAndCatalog(database);

    let seq = 1000;

    for (const state of ["cancelled", "expired"] as const) {
      for (const action of ["claim", "ready", "complete", "cancel", "release"] as const) {
        seq += 1;
        const orderId = `wo_${String(seq).padStart(32, "0")}`;

        database.prepare("DELETE FROM guild_work_orders").run();
        seedOrder(database, orderId, `addon:${REQUESTER}:prev-${seq}`, state, { crafterId: CRAFTER });

        const actor: WorkOrderActor = action === "ready" || action === "release" ? "crafter" : action === "claim" ? "other" : "requester";

        assert.equal(step(state, { type: action, by: actor, expired: false }), null);

        const result = await run(
          d1,
          Effect.flatMap(WorkOrderStore, store => store.action(action, { orderId, memberId: ACTOR_IDS[actor], now: BEFORE_EXPIRY })),
        );

        assert.deepEqual(result, { outcome: "refused", reason: "wrong_state" });
        assert.equal(database.prepare("SELECT state FROM guild_work_orders WHERE id = ?").get(orderId)?.["state"], state);
      }
    }
  });

  it("checks initial state, missing orders, list filters and targeted claims", async t => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => { database.close(); });
    seedMembersAndCatalog(database);

    const created = await run(
      d1,
      Effect.flatMap(WorkOrderStore, store => store.create({
        source: "addon",
        key: "sql-parity-create-1",
        requesterId: REQUESTER,
        recipe: "Stitch Runecloth Bag",
        quantity: 1,
        materials: "have",
        now: BEFORE_EXPIRY,
      })),
    );

    assert.equal(created.outcome, "created");

    if (created.outcome !== "created") assert.fail("expected created");
    assert.equal(created.order.state, WORK_ORDER_INITIAL_STATE);

    const actions: readonly WorkOrderAction[] = ["claim", "ready", "complete", "cancel", "release"];

    for (const action of actions) {
      const refused = await run(
        d1,
        Effect.flatMap(WorkOrderStore, store => store.action(action, {
          orderId: "wo_ffffffffffffffffffffffffffffffff",
          memberId: CRAFTER,
          now: BEFORE_EXPIRY,
        })),
      );

      assert.deepEqual(refused, { outcome: "refused", reason: "unknown_order" });
    }

    assert.equal(await run(d1, Effect.flatMap(WorkOrderStore, store => store.expireOrders(EXPIRES_AT))), 0);

    database.prepare("DELETE FROM guild_work_orders").run();
    seedOrder(database, "wo_00000000000000000000000000001001", "addon:m:open", "open");
    seedOrder(database, "wo_00000000000000000000000000001002", "addon:m:claimed", "claimed");
    seedOrder(database, "wo_00000000000000000000000000001003", "addon:m:ready", "ready");
    seedOrder(database, "wo_00000000000000000000000000001004", "addon:m:completed", "completed");
    seedOrder(database, "wo_00000000000000000000000000001005", "addon:m:cancelled", "cancelled");
    seedOrder(database, "wo_00000000000000000000000000001006", "addon:m:expired", "expired");

    const lists = await run(d1, Effect.flatMap(WorkOrderStore, store => store.lists(CRAFTER, BEFORE_EXPIRY)));

    assert.deepEqual(lists.available.map(order => order.state), ["open"]);
    assert.deepEqual(lists.claimedByMe.map(order => order.state), ["claimed", "ready"]);
    assert.deepEqual((await run(d1, Effect.flatMap(WorkOrderStore, store => store.lists(OTHER, EXPIRES_AT)))).claimedByMe, []);
    assert.deepEqual((await run(d1, Effect.flatMap(WorkOrderStore, store => store.lists(CRAFTER, EXPIRES_AT)))).available, []);

    const aimedId = "wo_00000000000000000000000000001007";

    seedOrder(database, aimedId, "addon:m:aimed", "open", { targetMemberId: CRAFTER });

    const outsiderClaim = await run(
      d1,
      Effect.flatMap(WorkOrderStore, store => store.action("claim", { orderId: aimedId, memberId: OTHER, now: BEFORE_EXPIRY })),
    );

    assert.deepEqual(outsiderClaim, { outcome: "refused", reason: "not_visible" });

    const targetClaim = await run(
      d1,
      Effect.flatMap(WorkOrderStore, store => store.action("claim", { orderId: aimedId, memberId: CRAFTER, now: BEFORE_EXPIRY })),
    );

    assert.equal(targetClaim.outcome, "ok");

    if (targetClaim.outcome !== "ok") assert.fail("expected targeted claim ok");
    assert.equal(targetClaim.order.state, "claimed");

    database.prepare(`INSERT INTO guild_work_order_actions (member_id, command_id, action, order_id, outcome, response, token, created_at)
      VALUES (?, 'cmd-bad-state', 'claim', ?, 'ok', ?, 'tok-bad', ?)`)
      .run(CRAFTER, aimedId, JSON.stringify({ ...targetClaim.order, state: "bogus" }), BEFORE_EXPIRY);

    await assert.rejects(() =>
      run(
        d1,
        Effect.flatMap(WorkOrderStore, store => store.action("claim", {
          orderId: aimedId,
          memberId: CRAFTER,
          now: BEFORE_EXPIRY,
          commandId: "cmd-bad-state",
        })),
      ));
  });
});
