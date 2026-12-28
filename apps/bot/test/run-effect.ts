import assert from "node:assert/strict";
import type { D1Database } from "@tiger/core/d1-types";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, runEffect, type Capability, type Contract, type FailureOf, type OutputOf, type Stop } from "../src/capabilities/contract.ts";
import { projection, type Answer } from "../src/capabilities/projection.ts";
import { D1Failed, enterStores, type EntryRun, type WaitUntilContext } from "../src/stores/d1.ts";
import { botOperationLayer, type BotOperation } from "../src/operation-layer.ts";
import type { StoreBindings } from "../src/stores/layers.ts";

export type TestStoreSource = D1Database | StoreBindings;

export type WithDb<T> = T & StoreBindings;

export type WithDbContext<T extends { readonly env: unknown }> = Omit<T, "env"> & { readonly env: WithDb<T["env"]> };

const toBindings = (source: TestStoreSource): StoreBindings =>
  "DB" in source ? source : { DB: source };

export const withTestLayer = <R, A>(
  layer: Layer.Layer<R>,
  body: (stores: EntryRun<R>) => Promise<A>,
): Promise<A> =>
  enterStores(() => layer, undefined, body);

export const withTestStores = <A>(
  source: TestStoreSource,
  body: (stores: EntryRun<BotOperation>) => Promise<A>,
): Promise<A> =>
  withTestLayer(botOperationLayer(toBindings(source)), body);

export interface RuntimeScopeTracker {
  readonly opens: number;
  totalCalls(): number;
  assertAllReleased(): void;
}

export async function runInOpenLayer<R, A>(
  layer: Layer.Layer<R>,
  tracker: RuntimeScopeTracker,
  body: (stores: EntryRun<R>) => Promise<A>,
): Promise<A> {
  const value = await withTestLayer(layer, async stores => {
    await stores(Effect.sync(() => undefined));
    const opensBefore = tracker.opens;
    const callsBefore = tracker.totalCalls();
    const result = await body(stores);
    assert.equal(tracker.opens - opensBefore, 0);
    assert.equal(tracker.totalCalls() - callsBefore, 0);

    return result;
  });

  tracker.assertAllReleased();

  return value;
}

export const runInOpenRuntime = <A>(
  source: TestStoreSource,
  tracker: RuntimeScopeTracker,
  body: (stores: EntryRun<BotOperation>) => Promise<A>,
): Promise<A> =>
  runInOpenLayer(botOperationLayer(toBindings(source)), tracker, body);

const isSettledExit = <A, E, R>(program: Effect.Effect<A, E, R>): program is Exit.Exit<A, E> => Exit.isExit(program);

const dieOnLeaseExit = <A>(exit: Exit.Exit<A, D1Failed | LeaseLost>): Exit.Exit<A, D1Failed> => {
  if (Exit.isSuccess(exit)) return Exit.succeed(exit.value);
  const found = Cause.findErrorOption(exit.cause);

  if (Option.isSome(found) && found.value instanceof D1Failed) return Exit.fail(found.value);

  return Exit.die(Cause.squash(exit.cause));
};

const dieOnLease = <A, R>(program: Effect.Effect<A, D1Failed | LeaseLost, R>): Effect.Effect<A, D1Failed, R> =>
  isSettledExit(program)
    ? dieOnLeaseExit(program)
    : Effect.catch(program, error => error instanceof D1Failed ? Effect.fail(error) : Effect.die(error));

export const run = <A>(
  source: TestStoreSource,
  program: Effect.Effect<A, D1Failed | LeaseLost, BotOperation>,
): Promise<A> =>
  withTestStores(source, stores => stores(dieOnLease(program)));

export const runLayer = <R, A>(
  layer: Layer.Layer<R>,
  program: Effect.Effect<A, D1Failed, R>,
): Promise<A> =>
  withTestLayer(layer, stores => stores(program));

export const runExit = <A, E>(
  source: TestStoreSource,
  program: Effect.Effect<A, E, BotOperation>,
): Promise<Exit.Exit<A, E>> =>
  withTestStores(source, stores => runExitWithStores(stores, program));

export const runWithStores = <R, A>(
  stores: EntryRun<R>,
  program: Effect.Effect<A, D1Failed | LeaseLost, R>,
): Promise<A> =>
  stores(dieOnLease(program));

export const runExitWithStores = <R, A, E>(
  stores: EntryRun<R>,
  program: Effect.Effect<A, E, R>,
): Promise<Exit.Exit<A, E>> =>
  isSettledExit(program) ? Promise.resolve(program) : stores(Effect.exit(program));

export const runWithoutOpening = <A>(program: Effect.Effect<A, D1Failed, BotOperation>): Promise<A> =>
  enterStores<BotOperation, A>(() => { throw new Error("settled exit must not open stores"); }, undefined, run => run(program));

export const withFakeOperation = <A, E, R>(program: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, BotOperation>> =>
  // SAFETY: the service fakes of these tests implement every method, so no program reads a store tag.
  Effect.provideContext(program, Context.empty() as Context.Context<BotOperation>);

const withoutStores = <A, E, R>(program: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
  // SAFETY: the service fakes of these tests implement every method, so no program reads a store tag.
  Effect.provideContext(program, Context.empty() as Context.Context<R>);

export const runPure = <A, E = never>(program: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(program);

export const runFake = <A, E = never, R = never>(program: Effect.Effect<A, E, R>): Promise<A> =>
  Effect.runPromise(withoutStores(program));

export const runSyncPure = <A, E = never>(program: Effect.Effect<A, E>): A =>
  Effect.runSync(program);

export const runCapability = async <C extends Contract, R, E extends FailureOf<C> | Stop = FailureOf<C>, P = R>(
  capability: Capability<C, R, E>,
  input: Schema.Json | C["input"]["Encoded"],
  services: Context.Context<P>,
): Promise<Result.Result<OutputOf<C>, FailureOf<C> | InvalidInput>> => {
  const settled = await Effect.runPromise(Effect.result(withoutStores(runEffect(capability, input, services))));

  if (Result.isFailure(settled) && (settled.failure instanceof D1Failed || settled.failure instanceof LeaseLost)) throw settled.failure;

  // SAFETY: a D1Failed failure was thrown above, so the failure is the contract failure or an invalid input.
  return settled as Result.Result<OutputOf<C>, FailureOf<C> | InvalidInput>;
};

export const runCapabilityIn = async <C extends Contract, P, R extends P | BotOperation, E extends FailureOf<C> | Stop = FailureOf<C>>(
  source: TestStoreSource,
  capability: Capability<C, R, E>,
  input: Schema.Json | C["input"]["Encoded"],
  services: Context.Context<P>,
): Promise<Result.Result<OutputOf<C>, FailureOf<C> | InvalidInput>> => {
  const settled = await withTestStores(source, stores => stores(Effect.result(runEffect(capability, input, services))));

  if (Result.isFailure(settled) && (settled.failure instanceof D1Failed || settled.failure instanceof LeaseLost)) throw settled.failure;

  // SAFETY: a D1Failed or LeaseLost failure was thrown above, so the failure is the contract failure or an invalid input.
  return settled as Result.Result<OutputOf<C>, FailureOf<C> | InvalidInput>;
};

export const projectCapability = <C extends Contract, R, E extends FailureOf<C> | Stop = FailureOf<C>>(capability: Capability<C, R, E>) => {
  const project = projection(capability);

  return <P>(input: Schema.Json | C["input"]["Encoded"], services: Context.Context<P>): Promise<Result.Result<Answer<C>, InvalidInput>> =>
    Effect.runPromise(withoutStores(project(input, services)));
};

export async function invokeCapability<C extends Contract, R, E extends FailureOf<C> | Stop = FailureOf<C>, P = R>(
  capability: Capability<C, R, E>,
  input: C["input"]["Encoded"],
  services: Context.Context<P>,
): Promise<OutputOf<C> | FailureOf<C>> {
  const result = await runCapability(capability, input, services);

  if (Result.isSuccess(result)) return result.success;

  if (result.failure instanceof InvalidInput) throw result.failure;

  return result.failure;
}

export const runPrepared = async <A>(
  source: TestStoreSource,
  prepared: Promise<Effect.Effect<A, D1Failed, BotOperation>>,
): Promise<A> => {
  const program = await prepared;

  return withTestStores(source, run => run(program));
};

export type PreparedAddonResult<A> =
  | { readonly kind: "response"; readonly response: A }
  | { readonly kind: "order" | "effect"; readonly effect: Effect.Effect<A, D1Failed, BotOperation> };

export const runPreparedAddon = async <A>(
  source: TestStoreSource,
  prepared: Promise<PreparedAddonResult<A>>,
): Promise<A> => {
  const result = await prepared;

  if (result.kind === "response") return result.response;

  return withTestStores(source, run => run(result.effect));
};

export const withDeferredTestLayer = <R, A>(
  layer: () => Layer.Layer<R>,
  context: WaitUntilContext,
  body: (stores: EntryRun<R>, scopedContext: WaitUntilContext, handoff: () => (() => Promise<void>) | undefined) => Promise<A>,
): Promise<A> =>
  enterStores(layer, context, body);

export async function createInteractionSigner(origin = "https://tigerteam.gg") {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");

  const sign = async (payload: Schema.Json): Promise<Request> => {
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const signature = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(timestamp + body))).toString("hex");

    return new Request(`${origin}/interactions`, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
    });
  };

  return { publicKey, sign };
}
