# Lifecycle modules

Each multi-step workflow or shared state column uses one pure transition definition under `packages/core/src/lifecycle/` that runtime code obeys and model checkers can import directly.

## Module shape

Put each lifecycle definition in `packages/core/src/lifecycle/<name>.ts` and import it through `@tiger/core/lifecycle/<name>` (exported via `./lifecycle/*` in `packages/core/package.json`).

- Define `const states = { ... } as const` as a static `xstate/fsm` transition table (static steps only; guards are separate pure functions). Each step is a `{ target }` object or `{}` for a self-step. Put guards such as lease checks (`attempt === attempt_base + attempts` for jobs) and counter updates (`attempts + 1`) in separate pure exported functions in the lifecycle module, and mirror them in the SQL `WHERE` and `SET` clauses.
- Export `<name>Machine = createFSM({ initial, context, states })` from `xstate/fsm`.
- Export `step(value, context, event)` calling `machine.transition` and returning the next value and context, or `null` when the machine refuses the event.
- Export `<Name>State = Schema.Literals([...])` from `effect/Schema`, plus a `Schema.Struct` for stored context when applicable.
- Keep lifecycle modules pure and synchronous: no `async`, no Effect services or runtime, no `Date.now()`, no `crypto`, no `any`, and no module-level mutable state. Pass timestamps and external outcomes as typed event fields with literal-union types.
- Use shared table helpers in `packages/core/src/lifecycle/table.ts` (`sourcesOf`, `targetOf`, `sqlStateList`, and `next`). The helpers accept static `{ target }` steps only; function steps are a type error and throw `TypeError` at runtime. Keep `packages/core/src/lifecycle/table.ts` free of `xstate` imports so callers and models can read the plain state table directly.

## Runtime integration and fences

- Do not store machine snapshots in D1 or Durable Object SQLite. Restore state from the existing stored columns, card keys, or ledger rows through Effect Schema or a pure decoder, and pass alarms, retries, and lease timeouts in as events.
- A job row keeps its lease for its whole life. A discarded preparation post job is deleted, and the next claim of the same key makes a new row with a new ID, so a stale worker never matches it. A worker fails a job only while the job is running, posting, or released by that worker to `created` (`canFailOwnedJob`), so a terminal error settles the job after the handler released its claim. A job that nobody claimed is failed through the stale path (`stale_after_ms`), and a job that a worker deferred is not failed by that worker.
- `tools/architecture/model.ts` and `tools/architecture/rules.ts` place `packages/core/src/lifecycle/` in the `core-lifecycle` layer. Modules in `core-lifecycle` may import only `xstate/fsm`, `effect/Schema`, and sibling `core-lifecycle` modules. Core transport, bot stores, bot domain, bot transport, and bot entrypoints may import `@tiger/core/lifecycle/*`.
- `tools/oxlint/tiger/lifecycle-state.ts` enforces the `tiger-lifecycle` fence rules:
  - `tiger-lifecycle/single-writer`: blocks SQL writes (`UPDATE`, `INSERT INTO`, `DELETE FROM`) to registered lifecycle and state tables (`jobs`, `guild_work_orders`, `event_deletion`, `event_signup_obligations`, `discord_admin_effects`, `discord_admin_requests`, `bot_requests`, `applications`, `bot_effects`) outside their single owner file.
  - `tiger-lifecycle/no-raw-state`: blocks hardcoded SQL state names in owner non-DDL literals for tables with a lifecycle module next to a registered state column, inside `INSERT` writes (`VALUES` or `SELECT`) to a registered table, or inside `<state column> = CASE ... END` expressions (`CREATE TABLE`, `CREATE INDEX`, and `CREATE UNIQUE INDEX` DDL stay exempt), and blocks raw card flag keys (`card-attempt`, `card-nonce`, `card-unconfirmed`, `card-posted`) outside `packages/core/src/lifecycle/`.
  - `tiger-lifecycle/ledger-writes`: blocks direct calls to `setResultRef`, `beginAttempt`, `updateAttempt`, or `clearAttempt` on `ledger` or `*.ledger` outside `packages/core/src/discord/post-once.ts`.
  - `tiger-lifecycle/marker-scan`: blocks `hasPostMarker` calls in runtime source outside `packages/core/src/discord/post-once.ts` and its permitted file (`apps/bot/src/events-object.ts`).
  - `tiger-lifecycle/fsm-only`: blocks `xstate`, non-fsm `xstate/*` subpaths, and `@xstate/*` in runtime source, and confines `xstate/fsm` to `packages/core/src/lifecycle/`. The one exception is the root `@xstate/effect` entry in an `actors` folder under `packages/core/src/lifecycle/`.
  - An actor in that folder runs in process only and keeps no durable state. A durable lifecycle keeps a static table and its SQL owner. Table modules do not import the folder.

## Discord posts

Every Discord post that must not repeat goes through `postOnce` or `recoverPostOnce` in `packages/core/src/discord/post-once.ts`. Both return Effects. The ledger and the message transport are values of Effects, and the machine runs each lifecycle command as one Effect. Do not add custom history scans or stored scan cursors outside `packages/core/src/discord/post-once.ts`. `tiger-lifecycle/marker-scan` enforces this rule in runtime source.

| Path | Location | Protocol status |
| --- | --- | --- |
| Channel posts | `apps/bot/src/channel-posts.ts` | Uses `postOnce` and `recoverPostOnce`. |
| Preparation posts | `apps/bot/src/preparation-commands.ts` | Uses `postOnce` and `recoverPostOnce`. |
| Prep draft cards | `apps/bot/src/prep-draft-workflow.ts` | Uses `postOnce`. |
| Boss strategy draft cards | `apps/bot/src/boss-strategy-commands.ts`, `apps/bot/src/agent-boss-strategy.ts`, `apps/bot/src/addon-strategy-edits.ts` | Uses `postOnce`. |
| Bounty and raid jobs | `apps/bot/src/raid-commands.ts` | Uses `postOnce` and `recoverPostOnce`. |
| Event cards | `apps/bot/src/events-object.ts` | Uses `postOnce` and `recoverPostOnce`. Permitted for card marker search modeled in `spec/lifecycle/event-delivery.tla.ts`. |
| GIF sends | `apps/bot/src/bot-effects.ts` | Off `postOnce`. Never sends again. |
| Survey forum pages | `apps/bot/src/survey-forum.ts` | Uses `postOnce` for page messages. The thread starter is a thread create and keeps its own thread-name search. |
| Profession forum pages | `apps/bot/src/profession-forum.ts` | Uses `postOnce` for page messages. The thread starter is a thread create and keeps its own thread-name search. |
| Bot replies | `apps/bot/src/bot-delivery.ts` | Off `postOnce`. Matches by reply reference and content on the reply path, not by marker. |
| Welcome board | `apps/bot/src/welcome-board.ts` | Off `postOnce`. One pinned message edited in place and matched by embed title. |
| Trial review thread setup | `apps/bot/src/review-commands.ts` | Off `postOnce`. Checks recent messages for buttons with no marker. |
| One-shot nonce sends | `apps/bot/src/bot-requests.ts`, `apps/bot/src/discord-admin.ts`, `apps/bot/src/agent-poll.ts`, `apps/bot/src/agent-surveys.ts`, `apps/bot/src/survey-dm-reply.ts`, `apps/bot/src/channel-posts.ts` | Off `postOnce`. Sends once with a retry nonce and has no recovery path. |

GIF sends stay off `postOnce`. Before delivery, `apps/bot/src/stores/effect-store.ts` moves each open `sending` GIF row to `uncertain`, and delivery lists only `pending` and `sending` rows, so an `uncertain` GIF never sends again. Moving GIF sends to `postOnce` would add a history read, an attempt row, and a hidden marker to each GIF, and it would turn a dropped send into a blocked row with no review path.

## Discord admin operations

`packages/core/src/lifecycle/admin-operation.ts` defines two static `xstate/fsm` tables and two pure driver decisions for Discord admin writes:

- `adminEffectMachine` owns `discord_admin_effects.state` (`prepared`, `sending`, `applied`, `failed`, `uncertain`, plus `none` before insert) with stored context `{ fence, done }`. `apps/bot/src/stores/operation-journal-store.ts` is the only writer of `discord_admin_effects`. `admin-call-store.ts`, `admin-plan-store.ts`, `audit-outbox-store.ts`, and `discord-admin-snapshot-store.ts` call its exported statement builders inside their own atomic batches.
- `adminRequestMachine` owns `discord_admin_requests.state` (`pending`, `applying`, `applied`, `rejected`, `expired`, `failed`, `cancelled`, plus `none` before insert) with context `{ isUndo }`. `apps/bot/src/stores/admin-store.ts` is the only writer of `discord_admin_requests`. `admin-call-store.ts` calls its exported statement builders. The SQL trigger `cancel_discord_admin_request` in `packages/core/migrations/041_bot_request_cancel.sql` performs the `cancel` step from `pending` to `cancelled`.
- `resolveOpenDecision` and `afterSendFailure` hold the pure takeover and send-failure decisions called by `apps/bot/src/discord-admin-snapshots.ts`.
- `discord_admin_steps`, `discord_admin_undo_effects`, `discord_admin_lock`, and `audit_outbox` do not get a machine because each has one owner file and single guarded statements.

## TLA-ts lifecycle models

Bounded TLA-ts models live in `spec/lifecycle/`. Each model imports its pure lifecycle module from `packages/core/src/lifecycle/` by a relative `.ts` path. See `spec/lifecycle/README.md` for the models, checked rules, state floors, and action maps.

Model rules:

- Keep all model inputs bounded with literal unions. Do not use open `number` or `string` action parameters. Keep each model below 100,000 distinct states.
- Keep module-level `let` state inside `spec/lifecycle/*.tla.ts` only. `tiger-patterns/no-module-level-mutable-state` forbids module state in `apps/*/src/` and `packages/*/src/`. Keep `no-comments/no-comments` active in `spec/lifecycle/`.
- Run `node tools/lifecycle-models/run.ts`. `verify/lifecycle-models.verify.json` runs it. The CI `models` job runs that family only when a change touches the lifecycle modules, the models, their runner or the packages. The nightly run always does. The runner verifies that the `.tla.ts` files in `spec/lifecycle/` match `EXPECTED_MODELS`, checks each model with `-noGenerateSpecTE`, and fails on a non-zero exit. It also fails on skipped exports (`tla-ts calls no` or partial `tla-ts checks`), a missing exported rule from `spec/lifecycle/README.md`, a distinct state count below the README floor, or a run longer than 120 s. It checks that every mutation in `tools/lifecycle-models/mutations.json` exits 12 in an isolated temporary directory, violates its `expectedInvariant`, and produces a nonempty counterexample trace.
- Do not weaken a model rule when a check finds a defect. Replay the counterexample trace against the real code as a `node --test` case first. Record confirmed faults for an owner decision, and document any named exclusion of kept base behavior in `spec/lifecycle/README.md`.

## When to use a state machine

Add a state machine when at least one of these conditions holds:

- State lives in TypeScript control flow, stored flags, or in-memory promise fields.
- More than one source file writes the same step or starts from the same state in a state column.
- A model-checked invariant requires pure transition code that a model checker can import.

Do not add a state machine when one owner file holds the state column and each transition is one guarded SQL statement across at most three states, or when a machine has no illegal step to refuse:

- The stored keys are one-way marks or counters read by one function.
- A status field only reports state and controls no step.
- Rows are a projection that a reconcile pass writes again from append-only facts.
- A column has only open and closed classes with one owner file and one guarded statement for each step.

## Lifecycles without a machine

- **Signup obligations** (`apps/bot/src/events-signup-owner.ts`): `event_signup_obligations.status` has two states (`pending`, `discharged`) and one guarded transition inside a Durable Object transaction. Pure decision helpers keep the logic testable without a wrapper machine.
- **Trial review** (`apps/bot/src/stores/trial-store.ts`): `trial_reviews.status` has two values (`open`, `decided`) and one guarded transition. Notice and outcome delivery columns are single-owner retry marks.
- **Application join** (`apps/bot/src/stores/application-store.ts`): registered in `tiger-lifecycle/single-writer` with `application-store.ts` as its sole writer. One owner file holds all guarded SQL transitions between `open`, `awaiting_join`, `unclaimed`, `accepted`, and `declined`, with no flags outside SQL.
- **Event reconcile body (`flush`)** (`apps/bot/src/events-object.ts`): `flush` reconciles stored facts (fingerprints, reminders, attendance, and roles); a machine would duplicate those conditions. Serial promise chains (`indexWork`, `roleDelivery`) and single-call result slots (`obligationWaiters`) hold no lifecycle state.
- **Workflow step retry** (`apps/bot/src/prep-draft-workflow.ts`): Cloudflare Workflows retry steps directly, and each step restores the post-once lifecycle from ledger rows.
- **Bot requests** (`apps/bot/src/stores/request-store.ts`): registered in `tiger-lifecycle/single-writer` with `request-store.ts` as its sole writer for `bot_requests` (active runtime states `received`, `gated`, `refused`, `capped`, `filed`, `failed`, `cancelled`; schema also retains legacy `issue_pending`). `request-cancel-store.ts`, `admin-store.ts`, and `research-store.ts` call its exported statement builders. The run lease and post slot own run execution.
- **`BotRun` Durable Object** (`apps/agent/src/bot-run.ts`): stored keys are one-way marks and counters, and the Pi harness owns run state.
- **`DiscordStandby` Durable Object** (`apps/bot/src/discord-standby.ts`): `phase` only reports status, `connection` is a single-flight guard, and `standby_events.status` has one owner that runs one event at a time.
- **Prep AI drafts** (`apps/bot/src/stores/prep-draft-store.ts`, `apps/bot/src/stores/approval-store.ts`): the two files share no step (`pending` versus `ready` and `publishing`), and each statement has attempt and revision guards.
- **Event repeat creates** (`apps/bot/src/stores/event-repeat-store.ts`): one owner file separates open and closed states with lease and revision guards, and its state helpers are already pure.
- **Bot effects** (`apps/bot/src/stores/effect-store.ts`): registered in `tiger-lifecycle/single-writer` with `effect-store.ts` as its sole writer for `bot_effects` (active runtime states `pending`, `sending`, `sent`, `uncertain`, `cancelled`, `failed`; schema also retains legacy `committed`). `bot-history-store.ts` calls its exported prune statement builder.
- **Bot runs** (`apps/bot/src/stores/run-store.ts`): one owner file holds all three states with lease-owner guards.
- **Raid roster proposals** (`apps/bot/src/stores/raid-store.ts`): one owner file guards `status` and `card_intent_state`, and card delivery uses the post-once lifecycle.
- **Addon settlement** (`apps/bot/src/stores/addon-settlement-store.ts`): one transition between two states with lease, commit token, and generation guards.
- **Legendary chains** (`apps/bot/src/stores/legendary-reconciliation-store.ts`): incident rows are a projection rebuilt from append-only chain events.
- **Live pulls** (`apps/bot/src/stores/pull-store.ts`): one owner file uses the job queue claim as its worker lease.
- **Addon reports and diagnostics** (`apps/bot/src/stores/addon-report-store.ts`, `apps/bot/src/stores/addon-diagnostics-store.ts`): single-owner retry marks with guarded statements.
