import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Stage } from "alchemy/Stage";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth/AuthProvider";
import * as Interaction from "alchemy/Interaction";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { State } from "alchemy/State/State";
import { STATE_STORE_VERSION } from "alchemy/State/HttpStateApi";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { stageState } from "../../stage-state.ts";

it.effect("test state is local even when automatic state updates are requested", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "tiger-stage-state-"))),
      dir => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );

    const result = yield* Effect.gen(function* () {
      const state = yield* yield* State;

      return { id: state.id, version: yield* state.getVersion(), stacks: yield* state.listStacks() };
    }).pipe(
      Effect.provide(stageState),
      provideFreshArtifactStore,
      Effect.provideService(AuthProviders, {}),
      Effect.provide(Interaction.layerNonInteractive()),
      Effect.provide(FetchHttpClient.layer),
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(Stage, "e2e-state-test"),
      Effect.provideService(AlchemyContext, { dotAlchemy: directory, dev: false, adopt: false, updateStateStore: true }),
      Effect.provide(NodeServices.layer),
    );

    assert.deepEqual(result, { id: "local", version: STATE_STORE_VERSION, stacks: [] });
  }));

it.effect("invalid test names fail before a state store can start", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(Effect.gen(function* () {
      return yield* yield* State;
    }).pipe(
      Effect.provide(stageState),
      provideFreshArtifactStore,
      Effect.provideService(AuthProviders, {}),
      Effect.provide(Interaction.layerNonInteractive()),
      Effect.provide(FetchHttpClient.layer),
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(AlchemyContext, { dotAlchemy: ".alchemy", dev: false, adopt: false }),
      Effect.provideService(Stage, "PROD"),
      Effect.provide(NodeServices.layer),
    ));

    assert.ok(Exit.isFailure(exit));
    const failure = Cause.squash(exit.cause);
    assert.match(failure instanceof Error ? failure.message : String(failure), /Test stage refused/u);
  }));
