import assert from "node:assert/strict";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { D1Failed, deferWork, type WaitUntilContext } from "../src/stores/d1.ts";
import { botOperationLayer } from "../src/operation-layer.ts";
import { TickScheduleStore } from "../src/stores/tick-schedule-store.ts";
import { withDeferredTestLayer, withTestStores, runPure, runWithStores, runExitWithStores } from "./run-effect.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";

class LeaseResource extends Context.Service<LeaseResource, {
  readonly label: string;
  readonly isClosed: () => boolean;
}>()("tiger/bot/test/LeaseResource") {}

const makeLease = (label: string) => {
  const state = { closed: false, acquisitions: 0, releases: 0 };

  const layer = Layer.effect(
    LeaseResource,
    Effect.acquireRelease(
      Effect.sync(() => {
        state.acquisitions += 1;

        return LeaseResource.of({
          label,
          isClosed: () => state.closed,
        });
      }),
      () => Effect.sync(() => {
        state.closed = true;
        state.releases += 1;
      }),
    ),
  );

  return { state, layer };
};

const makeGate = () => {
  let release = () => {};

  const promise = new Promise<void>(resolve => {
    release = resolve;
  });

  return { promise, release };
};

const makeWaitUntilCollector = () => {
  const tasks: Promise<void>[] = [];

  const context: WaitUntilContext = {
    waitUntil(task: Promise<void>): void {
      tasks.push(task);
    },
  };

  return {
    tasks,
    context,
    drain: async () => {
      await Promise.allSettled(tasks);
    },
  };
};

test("settled Exit programs open no runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const collector = makeWaitUntilCollector();

  await withDeferredTestLayer(() => botOperationLayer({ DB: d1 }), collector.context, async stores => {
    const reply = await runWithStores(stores, Effect.succeed({ ok: false, reason: "denied" }));
    assert.deepEqual(reply, { ok: false, reason: "denied" });

    const nothing = await runWithStores(stores, Effect.void);
    assert.equal(nothing, undefined);

    const cause = new RangeError("invalid input");
    const failure = Effect.fail(new D1Failed({ operation: "guard.check", cause }));

    await assert.rejects(() => runWithStores(stores, failure), error => error === cause);

    const exitSuccess = await runExitWithStores(stores, Effect.succeed(7));
    assert.equal(Exit.isSuccess(exitSuccess), true);

    if (Exit.isSuccess(exitSuccess)) assert.equal(exitSuccess.value, 7);

    const exitFailure = await runExitWithStores(stores, failure);
    assert.equal(Exit.isFailure(exitFailure), true);

    if (Exit.isFailure(exitFailure)) {
      const found = Cause.findErrorOption(exitFailure.cause);
      assert.equal(Option.isSome(found), true);

      if (Option.isSome(found)) assert.equal(found.value.cause, cause);
    }

    const defect = new TypeError("unexpected");
    await assert.rejects(() => runWithStores(stores, Effect.die(defect)), error => error === defect);
  });

  await collector.drain();
});

test("the first non-Exit program opens one runtime and the entry disposes it", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const tracker = trackAllStores(t);
  const collector = makeWaitUntilCollector();
  const now = "2026-12-10T19:00:00.000Z";

  await withDeferredTestLayer(() => botOperationLayer({ DB: d1 }), collector.context, async stores => {
    assert.equal(await runWithStores(stores, Effect.sync(() => 10 + 5)), 15);

    await runWithStores(stores, Effect.flatMap(TickScheduleStore, store => store.recordRuns(["welcome board"], now)));

    const lazyCause = new Error("lazy failure");

    await assert.rejects(
      () => runWithStores(stores, Effect.gen(function* () {
        return yield* Effect.fail(new D1Failed({ operation: "tick.lazy", cause: lazyCause }));
      })),
      error => error === lazyCause,
    );

  });

  await collector.drain();
  assert.equal(tracker.disposes, 1);
  tracker.assertAllReleased();

  tracker.reset();

  await withTestStores(d1, async stores => {
    const exit = await runExitWithStores(stores, Effect.flatMap(TickScheduleStore, store => store.readLastRuns()));
    assert.equal(Exit.isSuccess(exit), true);

    if (Exit.isSuccess(exit)) assert.deepEqual([...exit.value.entries()], [["welcome board", Date.parse(now)]]);

    assert.equal(await runWithStores(stores, Effect.succeed("ready")), "ready");
  });

  assert.equal(tracker.disposes, 1);
  tracker.assertAllReleased();
});

test("deferred work that first uses the runtime after the entry body returned finds it open and the runtime closes after it", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("late-first-use");
  const collector = makeWaitUntilCollector();
  const gate = makeGate();
  t.after(() => { gate.release(); });
  const closedAtUse: boolean[] = [];

  await withDeferredTestLayer(() => lease.layer, collector.context, async (stores, scopedContext) => {
    scopedContext.waitUntil((async () => {
      await gate.promise;
      closedAtUse.push(await runWithStores(stores, Effect.map(LeaseResource, resource => resource.isClosed())));

      scopedContext.waitUntil((async () => {
        await new Promise(resolve => setImmediate(resolve));
        closedAtUse.push(await runWithStores(stores, Effect.map(LeaseResource, resource => resource.isClosed())));
      })());
    })());
  });

  assert.equal(lease.state.acquisitions, 0);
  assert.equal(tracker.opens, 0);
  gate.release();
  await collector.drain();

  assert.deepEqual(closedAtUse, [false, false]);
  assert.equal(lease.state.releases, 1);
  assert.equal(tracker.disposes, 1);
});

test("a host waitUntil that throws still drains once and disposes the runtime", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("throwing-wait-until");
  const gate = makeGate();
  t.after(() => { gate.release(); });
  let registered = 0;

  const context: WaitUntilContext = {
    waitUntil() {
      registered += 1;

      if (registered > 1) throw new Error("host refused waitUntil");
    },
  };

  const entered = withDeferredTestLayer(() => lease.layer, context, async (stores, scopedContext) => {
    scopedContext.waitUntil((async () => {
      await gate.promise;
      await runWithStores(stores, Effect.map(LeaseResource, resource => resource.label));
    })());
  });

  gate.release();
  await entered;

  assert.equal(registered, 2);
  assert.equal(lease.state.releases, 1);
  assert.equal(tracker.disposes, 1);
});

test("a host that refuses the first waitUntil leaves no pending task and the entry still closes", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("refused-first-wait-until");

  const context: WaitUntilContext = {
    waitUntil() {
      throw new Error("host refused waitUntil");
    },
  };

  const entered = withDeferredTestLayer(() => lease.layer, context, async (stores, scopedContext) => {
    await runWithStores(stores, Effect.map(LeaseResource, resource => resource.label));
    assert.throws(() => { scopedContext.waitUntil(new Promise<void>(() => undefined)); }, /host refused waitUntil/u);
  });

  const outcome = await Promise.race([entered.then(() => "closed"), new Promise<string>(resolve => { setTimeout(() => { resolve("hung"); }, 500); })]);

  assert.equal(outcome, "closed");
  assert.equal(lease.state.releases, 1);
  assert.equal(tracker.disposes, 1);
});

test("after the entry has closed a late program is refused and opens no runtime", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("late-after-close");
  const collector = makeWaitUntilCollector();

  const entry = await withDeferredTestLayer(() => lease.layer, collector.context, async (stores, scopedContext) => ({ stores, scopedContext }));
  await collector.drain();

  await assert.rejects(() => runWithStores(entry.stores, Effect.map(LeaseResource, resource => resource.label)), /store scope is closed/u);
  assert.throws(() => entry.scopedContext.waitUntil(Promise.resolve()), /store scope is closed/u);
  assert.equal(lease.state.acquisitions, 0);
  assert.equal(tracker.opens, 0);
});

test("after the entry has closed a settled program and deferred work are refused and start nothing", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("settled-after-close");
  const collector = makeWaitUntilCollector();
  let ran = false;

  const entry = await withDeferredTestLayer(() => lease.layer, collector.context, async (stores, scopedContext) => ({ stores, scopedContext }));
  await collector.drain();

  await assert.rejects(() => runWithStores(entry.stores, Exit.succeed("settled")), /store scope is closed/u);
  await assert.rejects(() => runPure(deferWork(entry.scopedContext, Effect.sync(() => { ran = true; }))), /store scope is closed/u);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(ran, false, "late deferred work starts nothing");
  assert.equal(tracker.opens, 0);
});

test("a runtime opened by the body is disposed once when the entry closes", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("body-open");
  const collector = makeWaitUntilCollector();

  const entry = await withDeferredTestLayer(() => lease.layer, collector.context, async (stores, scopedContext) => {
    await runWithStores(stores, Effect.map(LeaseResource, resource => resource.label));

    return { stores, scopedContext };
  });

  await collector.drain();
  assert.equal(lease.state.releases, 1);
  assert.equal(tracker.disposes, 1);
  await assert.rejects(() => runWithStores(entry.stores, Effect.map(LeaseResource, resource => resource.label)), /store scope is closed/u);
});

test("deferWork keeps the runtime open until deferred work finishes", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("request-1");
  const collector = makeWaitUntilCollector();
  const gate = makeGate();
  t.after(() => { gate.release(); });

  let sawLabel = "";
  let closedWhenWorkResumed: boolean | undefined;
  let workFinished = false;

  const response = await withDeferredTestLayer(() => lease.layer, collector.context, async (stores, scopedContext) =>
    runWithStores(stores, Effect.gen(function* () {
      yield* deferWork(scopedContext, Effect.gen(function* () {
        const resource = yield* LeaseResource;
        yield* Effect.promise(() => gate.promise);
        sawLabel = resource.label;
        closedWhenWorkResumed = resource.isClosed();
        workFinished = true;
      }));

      return "accepted";
    })),
  );

  assert.equal(response, "accepted");
  assert.equal(workFinished, false);
  assert.equal(tracker.disposes, 0);
  assert.equal(lease.state.releases, 0);
  assert.equal(lease.state.closed, false);

  gate.release();
  await collector.drain();

  assert.equal(workFinished, true);
  assert.equal(sawLabel, "request-1");
  assert.equal(closedWhenWorkResumed, false);
  assert.equal(lease.state.releases, 1);
  assert.equal(lease.state.closed, true);
  assert.equal(tracker.disposes, 1);
});

test("deferWork disposes the runtime only after failing deferred work settles", async t => {
  const tracker = trackAllStores(t);
  const lease = makeLease("request-fail");
  const collector = makeWaitUntilCollector();
  const gate = makeGate();
  t.after(() => { gate.release(); });

  let closedWhenWorkFailed: boolean | undefined;

  await withDeferredTestLayer(() => lease.layer, collector.context, async (stores, scopedContext) =>
    runWithStores(stores, deferWork(scopedContext, Effect.gen(function* () {
      const resource = yield* LeaseResource;
      yield* Effect.promise(() => gate.promise);
      closedWhenWorkFailed = resource.isClosed();

      return yield* Effect.fail(new D1Failed({ operation: "defer.fail", cause: new Error("boom") }));
    }).pipe(Effect.orDie))),
  );

  assert.equal(lease.state.closed, false);
  assert.equal(tracker.disposes, 0);

  gate.release();
  await collector.drain();

  assert.equal(closedWhenWorkFailed, false);
  assert.equal(lease.state.closed, true);
  assert.equal(tracker.disposes, 1);
});
