import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFSM } from "xstate/fsm";
import { next, sourcesOf, sqlStateList, targetOf, type StateTable, type TransitionSpec } from "@tiger/core/lifecycle/table";

const sampleStates = {
  created: {
    on: {
      enqueue: { target: "enqueued" },
      claim: { target: "running" },
      fail: { target: "failed" },
    },
  },
  enqueued: {
    on: {
      release: { target: "created" },
      claim: { target: "running" },
      fail: { target: "failed" },
    },
  },
  running: {
    on: {
      renew: {},
      startPosting: { target: "posting" },
      complete: { target: "done" },
      retry: { target: "created" },
      fail: { target: "failed" },
    },
  },
  posting: {
    on: {
      complete: { target: "done" },
      retry: { target: "created" },
      fail: { target: "failed" },
    },
  },
  done: {
    on: {
      reopenDone: { target: "created" },
    },
  },
  failed: {
    on: {
      reopen: { target: "created" },
    },
  },
} as const;

type SampleState = keyof typeof sampleStates;

const SAMPLE_STATES: readonly SampleState[] = ["created", "enqueued", "running", "posting", "done", "failed"];

const SAMPLE_EVENTS = [
  "enqueue",
  "release",
  "claim",
  "renew",
  "startPosting",
  "complete",
  "retry",
  "fail",
  "reopen",
  "reopenDone",
  "unknownEvent",
  "toString",
  "constructor",
] as const;

describe("lifecycle table helpers", () => {
  it("matches xstate/fsm machine.transition for every state and event of a static table", () => {
    const machine = createFSM({
      initial: "created",
      states: sampleStates,
    });

    let checked = 0;

    for (const state of SAMPLE_STATES) {
      const snapshot = { ...machine.initialState, value: state };

      for (const eventType of SAMPLE_EVENTS) {
        const [after, effects] = machine.transition(snapshot, { type: eventType });
        const computed = next(sampleStates, state, eventType);

        assert.deepEqual(effects, []);
        assert.equal(computed ?? state, after.value, `${state} + ${eventType}`);
        assert.equal(computed !== null, sourcesOf(sampleStates, eventType).includes(state), `${state} + ${eventType} source membership`);
        checked += 1;
      }
    }

    assert.equal(checked, SAMPLE_STATES.length * SAMPLE_EVENTS.length);
  });

  it("reads sourcesOf and targetOf for single, shared, self, ambiguous, and missing events", () => {
    assert.deepEqual(sourcesOf(sampleStates, "enqueue"), ["created"]);
    assert.deepEqual(sourcesOf(sampleStates, "claim"), ["created", "enqueued"]);
    assert.deepEqual(sourcesOf(sampleStates, "complete"), ["running", "posting"]);
    assert.deepEqual(sourcesOf(sampleStates, "fail"), ["created", "enqueued", "running", "posting"]);
    assert.deepEqual(sourcesOf(sampleStates, "renew"), ["running"]);
    assert.deepEqual(sourcesOf(sampleStates, "missing"), []);
    assert.deepEqual(sourcesOf(sampleStates, "toString"), []);

    assert.equal(targetOf(sampleStates, "enqueue"), "enqueued");
    assert.equal(targetOf(sampleStates, "claim"), "running");
    assert.equal(targetOf(sampleStates, "complete"), "done");
    assert.equal(targetOf(sampleStates, "fail"), "failed");
    assert.equal(targetOf(sampleStates, "renew"), "running");
    assert.equal(targetOf(sampleStates, "missing"), null);
    assert.equal(targetOf(sampleStates, "constructor"), null);

    const toggleStates = {
      off: { on: { toggle: { target: "on" } } },
      on: { on: { toggle: { target: "off" } } },
    } as const;

    assert.deepEqual(sourcesOf(toggleStates, "toggle"), ["off", "on"]);
    assert.equal(targetOf(toggleStates, "toggle"), null);
    assert.equal(next(toggleStates, "off", "toggle"), "on");
    assert.equal(next(toggleStates, "on", "toggle"), "off");
  });

  it("rejects function transitions in the type system and throws at runtime", () => {
    type IsStaticTable<TTable, TState extends string> = TTable extends StateTable<TState> ? true : false;

    type IsStaticSpec<TSpec, TState extends string> = TSpec extends TransitionSpec<TState> ? true : false;

    type FunctionTable = {
      readonly idle: {
        readonly on: {
          readonly go: (args: { readonly context: { readonly count: number } }) => { readonly target: "busy" } | undefined;
        };
      };
      readonly busy: Record<never, never>;
    };

    type CallableWithTarget = (() => { readonly target: "busy" }) & { readonly target: "busy" };

    type StaticChecks = [
      IsStaticTable<typeof sampleStates, SampleState>,
      IsStaticTable<FunctionTable, "idle" | "busy">,
      IsStaticSpec<CallableWithTarget, "idle" | "busy">,
    ];

    [true, false, false] satisfies StaticChecks;

    const dynamicRaw = Object.create(null);
    dynamicRaw.idle = {
      on: {
        go: () => ({ target: "busy" }),
      },
    };
    dynamicRaw.busy = {};
    // SAFETY: test fixture bypasses static typing to verify runtime refusal of function steps.
    const dynamicTable = dynamicRaw as StateTable<"idle" | "busy">;

    assert.throws(() => next(dynamicTable, "idle", "go"), TypeError);
    assert.throws(() => targetOf(dynamicTable, "go"), TypeError);
    assert.throws(() => sourcesOf(dynamicTable, "go"), TypeError);
  });

  it("ignores inherited prototype state keys in next, sourcesOf, and targetOf, and ignores inherited events", () => {
    const inherited = Object.create({ ghost: { on: { wake: { target: "idle" } } } });
    const inheritedOn = Object.create({ phantom: { target: "idle" } });
    inheritedOn.stay = {};
    inherited.idle = { on: inheritedOn };
    inherited.second = { on: { stay: { target: "idle" } } };
    // SAFETY: test fixture checks Object.hasOwn defense against inherited prototype properties.
    const table = inherited as StateTable<"idle" | "second" | "ghost">;

    assert.equal(next(table, "idle", "stay"), "idle");
    assert.equal(next(table, "ghost", "wake"), null);
    assert.equal(next(table, "idle", "phantom"), null);
    assert.deepEqual(sourcesOf(table, "wake"), []);
    assert.deepEqual(sourcesOf(table, "phantom"), []);
    assert.deepEqual(sourcesOf(table, "stay"), ["idle", "second"]);
    assert.equal(targetOf(table, "wake"), null);
    assert.equal(targetOf(table, "phantom"), null);
    assert.equal(targetOf(table, "stay"), "idle");
  });

  it("formats sqlStateList and rejects empty or invalid state names", () => {
    assert.equal(sqlStateList(["created"]), "'created'");
    assert.equal(sqlStateList(["running", "posting"]), "'running', 'posting'");
    assert.equal(sqlStateList(["open_state", "next-state"]), "'open_state', 'next-state'");

    assert.throws(() => sqlStateList([]), RangeError);
    assert.throws(() => sqlStateList(["created' OR '1'='1"]), RangeError);
    assert.throws(() => sqlStateList(["Upper"]), RangeError);
    assert.throws(() => sqlStateList(["has space"]), RangeError);
  });
});
