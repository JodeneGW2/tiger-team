# Bot D1 stores

Keep all runtime D1 operations inside `apps/bot/src/stores/`.
The `tiger-d1/no-d1-outside-store` rule in `tools/oxlint/tiger/d1-boundary.ts` enforces this boundary.

## File naming

- Put each aggregate store in `apps/bot/src/stores/<aggregate>-store.ts`.
- Keep shared D1 error and runtime boundary helpers in `apps/bot/src/stores/d1.ts`.
- Compose store layers only in `apps/bot/src/stores/layers.ts`.
- Put shared domain logic in `apps/bot/src/domain/`. Put D1 stores and store-side types and values in `apps/bot/src/stores/`. Import a name from the file that defines it. The `tiger-runtime/no-reexport` rule refuses a re-export.
- Keep the D1 binding types in `packages/core/src/data/d1-types.ts`. Core code and the test adapter import them from there.

## Service shape

- Define a `Context.Service` class with the tag format `"tiger/bot/<Name>Store"`.
- Create one store per write owner of a table family. A module with no D1 call gets no store.
- Keep SQL text, bind order, `D1Database` handles, and prepared statements inside the store.
- Give a single store ownership of any cross-table `batch` call.

## Time

- Time belongs to the caller. Do not call `Date.now()`, `new Date()`, or `performance.now()` inside `apps/bot/src/stores/`.
- Accept `now` (ISO string) or `nowMs` (epoch milliseconds) as a method parameter.
- In Effect callers such as `apps/bot/src/bot-runner.ts`, read `Clock.currentTimeMillis` at the point of use. Read it again on each heartbeat and before finishing a run.

## Layers and lifetime

- Entry modules own runtimes and call domain Effect functions. Domain functions use store services. Stores use `@tiger/core` and other modules in `apps/bot/src/stores/`. Do not import in the reverse direction. The `tiger-runtime/no-promise-entry` and `tiger-runtime/no-core-import` rules in `tools/oxlint/tiger/promise-entry.ts` enforce this rule.
- Call `enterStores` only in the allowed entry modules (`apps/bot/src/index.ts`, `apps/bot/src/events-object.ts`, `apps/bot/src/discord-standby.ts`, `apps/bot/src/prep-draft-workflow.ts`, `apps/bot/src/e2e-stage.ts`), and test entry helpers (`apps/bot/test/run-effect.ts`, `apps/bot/test/store-runtime-tracker.ts`).
- Expose `static layer(db: D1Database)` as the only layer constructor on each store class.
- Return `Layer.succeed(Store, Store.of(...))` for a bound store. Use `Layer.effect` only when the store needs another service.
- Keep `apps/bot/src/stores/layers.ts` focused on composing `botStoresLayer(bindings)`. Put `botOperationLayer(env)` and the `BotOperation` type in `apps/bot/src/operation-layer.ts`; each cache owner adds its layer and service there.
- When a store depends on another store or service, supply that dependency with `Layer.provide` (to hide it from `BotStores`) or `Layer.provideMerge` (to also expose it in `BotStores`). Do not use bare `Layer.mergeAll`, because `Layer.mergeAll` does not satisfy dependencies between its inputs.
- Assign each shared dependency layer to one `const` binding in `botStoresLayer(bindings)` and pass that same reference into every `Layer.provide` or `Layer.provideMerge` call. Within one operation, Effect memoizes layers by reference identity, so one dependency layer instance is acquired and reused across consumers. Do not wrap shared dependency layers in `Layer.fresh`.
- Call `enterStores(layer, context, body)` from `apps/bot/src/stores/d1.ts` once per Worker operation (request, queue delivery, scheduled tick, workflow run, or Durable Object operation). It opens the runtime on the first program that is not an `Exit` value, so a refusal opens none.
- `enterStores` keeps the runtime open through the final store write and disposes it when the body and all work registered on the body's `context` argument have settled. Run domain Effect functions with the body's `run(program)` argument inside the entry handler. After the entry closes, `run` (also for an `Exit` value) and `context.waitUntil` throw. Never pass `run` or a `D1Database` into domain functions. A stream response hands the disposal to the stream through `handoff`. If the setup of the stream fails, `attachStream` in `apps/bot/src/events.ts` disposes the entry once. A cancelled stream interrupts its producer and waits for it before the entry disposes.
- Use `deferWork(context, work)` to schedule background Effect work while keeping the runtime open until the task settles. `deferWork` starts the work only after `context.waitUntil` has accepted it, so a closed entry starts nothing. Handle typed errors inside `work` so its error type is `never`. Never pass the raw outer `waitUntil` context. Use `deferPlainWork(context, work)` for work that needs no store service, so a refusal that needs no store opens no runtime (the deferred command reply uses it).
- Never store a layer, `Context`, or runtime at module scope.
- Keep store work as Effects. Core ports (`postOnce`, the message transport, the model usage port, the Pi tool loop) take and return Effects, so no bot code turns a store Effect into a Promise.
- The Discord REST functions (`discordFetchWithRetry` in `packages/core/src/discord/client.ts`, `discordResponse`, `discordRequest` and `sendDiscordRequest` in `apps/bot/src/discord-rest.ts`, `adminDiscord` in `apps/bot/src/discord-admin-http.ts`) return Effects. A `DiscordFetch<R>` carries the services that its `around` hooks need, and the REST Effect requires `R`. A guard that must run before each Discord request is an `around` hook (`guardDiscordFetch` in `apps/bot/src/discord-guard.ts`, `runReadCache` in `apps/bot/src/agent-run-reads.ts`). It reads its services from the Effect context of the caller. A Discord write must go through `discordFetchWithRetry`; a guarded transport called as a plain `fetch` skips its hooks. The `tiger-discord/no-direct-rest` rule in `tools/oxlint/tiger/discord-rest-boundary.ts` rejects a call whose first argument is a Discord API URL (a string, a template, a concatenation, or a local constant bound to one), for any callee name, in runtime source outside `packages/core/src/discord/`, `apps/bot/src/discord-rest.ts` and `apps/bot/src/discord-admin-http.ts`. Only the OAuth token POST and the `users/@me` GET in `apps/bot/src/events-access.ts`, `apps/bot/src/events-activity.ts` and `apps/bot/src/application.ts`, and the `gateway/bot` call in `apps/bot/src/discord-standby.ts` and `apps/relay/src/main.ts`, may use a plain transport, and only with that endpoint and HTTP method. The `tiger-discord/no-origin-literal` rule refuses the Discord API origin as a literal in bot and relay runtime source; use `DISCORD_API` from `@tiger/core/discord`.
- Keep dynamic imports for stores in `apps/bot/src/index.ts` and `apps/bot/src/main.ts` so startup import graphs stay small.

## Errors

- Wrap D1 calls with `tryD1("<store-slug>.<method>", run)` from `apps/bot/src/stores/d1.ts`. It maps synchronous throws and rejected promises to `D1Failed`.
- Keep `D1Failed.cause` private. Pass it through `failureCode` before logging.
- Add a domain `Data.TaggedError` only when a caller branches on that failure.
- Do not add `throw new Error` or `switch` statements in new store code. Use tagged errors, `Match`, or lookup tables.

## Row decoding

- Hoist schemas and decoders to module scope.
- Keep existing fallback behavior such as ignoring invalid dates in `apps/bot/src/stores/tick-schedule-store.ts`.

## Test call form

- Run Effect domain functions and capabilities in `node --test` through the helpers in `apps/bot/test/run-effect.ts` (`run`, `runExit`, `runPure`, `runSyncPure`, `runCapability`, `invokeCapability`, `projectCapability`, `runWithStores`, `runExitWithStores`, `withTestStores`).
- Write new direct store and Effect tests under `apps/bot/test/effect/` with the `.effect.test.ts` suffix (for example `apps/bot/test/effect/stores.effect.test.ts`). Keeping them in that subdirectory stops `apps/bot/test/*.test.ts` in `npm test` from running them under `node --test`.
- Use `it.effect` and `layer(...)` from `@effect/vitest` with `openMigratedDatabase()` from `packages/core/test/data-test-adapter.ts` released via `Effect.acquireRelease`.
- Run direct Effect tests offline with `npm run test:effect`. That script uses `tools/vitest.effect.config.ts` and never touches Cloudflare or the network. Do not reuse `apps/bot/vitest.config.ts`, which deploys a real stage.
- Do not call `enterStores`, `Effect.run*`, or `ManagedRuntime.make` inside test code. Use the helpers in `apps/bot/test/run-effect.ts`.
- Add a synthetic failure-injection case for each `batch` call to confirm rollback and `D1Failed`.

## Statement counts

- Wrap `SqliteD1` or another `D1Database` with `countD1(db)` from `packages/core/test/data-test-adapter.ts`.
- Use `counts()`, `reset()`, and `measure(run)` to compare executed statements and batches before and after a change on hot paths. `countD1` counts `run`, `first`, `all`, and each item inside `batch`, unwraps `SqliteD1` statements during `batch`, and omits `batch` when the wrapped handle omits it.
