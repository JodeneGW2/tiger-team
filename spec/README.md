# Protocol specifications

This directory contains Spock 0.18.0 protocol models for Tiger Team. The checker runs only as a development and CI check. Worker runtime modules do not import `spock-cli`.

Run the checks from the repository root inside `nix develop --offline`:

```sh
npm run check:specs
```

## ReminderCancel (`spec/ReminderCancel.spock`)

This model checks the personal reminder cancel protocol under conformance laws L1, L3, L4, and L7.

### Bounds and assumptions

- `Member = {m1, m2}`. `OWNER` is `m1`. `m2` is another member.
- `Reminder = {r1, r2}`. Both reminders start `Open` and belong to `m1`.
- `Call = {c1, c2}`. One `Call` atom models one `(request_id, call_id)` pair. A second call or another request is a different `Call` atom.
- `symmetry = [Reminder, Call]`.
- At most one call pauses between a zero-change `UPDATE` and the confirmation `SELECT`.
- At most one eligible owner call is tracked after a dispatched `UPDATE` fails on an open reminder, for the `witness_retry_after_failed_update` reachability check.
- `UPDATE` is atomic in D1, including the `NOT EXISTS` guards against reusing one call key on a second reminder or cancelling a reminder with an active `post_once_attempts` row (`reminder:<id>` or `reminder-dm:<id>`), and the `channel_ref IS NULL AND dm_ref IS NULL` receipt guard.
- `PostOnceStore.beginAttempt` is atomic in D1 and requires `status = 'open' AND channel_ref IS NULL AND dm_ref IS NULL`.
- In `apps/bot/src/reminders.ts`, `clearAttempt` reuses that same fence after `setResultRef` writes a receipt, so `post_once_attempts` stays after a successful post. Modeling `deliver_post_receipt` as clearing the attempt while keeping the receipt is strictly weaker (more permissive) for safety and exercises the receipt guard independently.
- The model omits time, pre-dispatch prepare failures (which leave stored rows unchanged), and SQLite `NULL` comparison internals beyond `Cancelled(None)`.

### Action map

| Model action | Source location | Behavior |
| --- | --- | --- |
| `State::cancel_commit` | `apps/bot/src/stores/reminder-store.ts` (`cancel`), `apps/bot/src/reminders.ts` (`cancelReminder`) | The atomic `UPDATE` changes 1 row and returns `true`. |
| `State::cancel_commit_lost_reply` | `apps/bot/src/stores/reminder-store.ts` (`cancel`), `apps/bot/src/agent-reminders.ts` (`runCancelReminder`) | The atomic `UPDATE` changes 1 row, then the reply is lost and surfaces as `unknown_commit`. |
| `State::cancel_update_failed` | `apps/bot/src/stores/reminder-store.ts` (`cancel`), `apps/bot/src/agent-reminders.ts` (`runCancelReminder`) | The dispatched `UPDATE` fails before it changes the row. The row stays unchanged (open reminders stay open), and the bot returns `unknown_commit`. |
| `State::cancel_miss` | `apps/bot/src/stores/reminder-store.ts` (`cancel`, `meta.changes === 0`), `apps/bot/src/reminders.ts` (`cancelReminder`) | The atomic `UPDATE` changes 0 rows and enters the confirmation `SELECT` when `CONFIRM_SAME_CALL` is `true`. |
| `State::cancel_confirm_reply` | `apps/bot/src/stores/reminder-store.ts` (`confirmCancelledByCall`) | The confirmation `SELECT` returns a match (`Confirmed`) or no match (`Refused`). |
| `State::cancel_confirm_lost` | `apps/bot/src/stores/reminder-store.ts` (`confirmCancelledByCall`), `apps/bot/src/agent-reminders.ts` (`runCancelReminder`) | The confirmation `SELECT` fails or loses its reply and surfaces as `unknown_commit`. |
| `State::cancel_legacy` | `apps/bot/src/reminders.ts` (`cancelReminder` with `call === undefined` or pre-migration-179 Worker) | Cancels an open reminder with `NULL` call columns (`Cancelled(None)`). |
| `State::deliver_begin` | `packages/core/src/discord/post-once.ts` (`beginAttempt`), `apps/bot/src/stores/post-once-store.ts` (`beginAttempt`), `apps/bot/src/reminders.ts` (`postReminder` fence) | Inserts a `post_once_attempts` row before Discord POST (`Idle -> Attempted`). Requires `status = 'open'` when `CHECK_OPEN_ON_ATTEMPT` is `true`. |
| `State::deliver_refused_clear` | `packages/core/src/discord/post-once.ts` (the `clearAttempt` command on a 4xx refusal or pre-POST `readResultRef` error), `apps/bot/src/stores/post-once-store.ts` (`clearAttempt`) | Clears `post_once_attempts` on an open reminder without posting (`Attempted -> Idle`). |
| `State::deliver_post_lost` | `packages/core/src/discord/post-once.ts` (`createMessage`) | Discord accepts the POST while `post_once_attempts` stays (lost reply, crash before `setResultRef`, or fenced `clearAttempt` in a weakened model; `Attempted -> PostedWithAttempt`). |
| `State::deliver_post_receipt` | `packages/core/src/discord/post-once.ts` (`createMessage` or `recoverPostOnce`), `apps/bot/src/stores/reminder-store.ts` (`setDeliveryRef`) | Records `channel_ref` or `dm_ref` on an open reminder and treats the attempt as absent (`Attempted | PostedWithAttempt -> Receipted`). |
| `State::deliver_finish_sent` | `apps/bot/src/stores/reminder-store.ts` (`finish`), `apps/bot/src/reminders.ts` (`finish`, status `sent`) | Marks an open receipted reminder as `sent`. |
| `State::deliver_failed` | `apps/bot/src/stores/reminder-store.ts` (`failWithAttempts`), `apps/bot/src/reminders.ts` (`failWithAttempts`, status `failed`) | Marks an open unreceipted reminder as `failed`, keeping any attempt row. |

### Models and bounded-check results

Evidence tier: `bounded-checked` with `spock check spec --exact --no-gpu --no-cache` (Spock 0.18.0).

| Model | Guard change | Expected result | Distinct | Generated | Depth |
| --- | --- | --- | ---: | ---: | ---: |
| `safe` | None | `ok` | 38941 | 509575 | 10 |
| `no_owner_check` | `CHECK_OWNER = false` | `invariant(State::owner_only_cancel)` | 5 | 14 | 2 |
| `no_open_check` | `CHECK_OPEN = false` | `step_property(State::closed_stays_closed)` | 11 | 30 | 3 |
| `no_attempt_check_on_cancel` | `CHECK_NO_ATTEMPT_ON_CANCEL = false` | `invariant(State::cancelled_never_posted)` | 923 | 2137 | 4 |
| `no_receipt_check_on_cancel` | `CHECK_NO_RECEIPT_ON_CANCEL = false` | `invariant(State::cancelled_never_posted)` | 931 | 2299 | 4 |
| `no_open_check_on_attempt` | `CHECK_OPEN_ON_ATTEMPT = false` | `invariant(State::cancelled_never_posted)` | 295 | 548 | 4 |
| `no_cancel_call_recorded` | `RECORD_CANCEL_CALL = false` | `invariant(State::refused_is_truthful)` | 141 | 246 | 4 |
| `no_confirm_read` | `CONFIRM_SAME_CALL = false` | `invariant(State::refused_is_truthful)` | 11 | 29 | 3 |
| `no_confirm_call_match` | `CHECK_CONFIRM_CALL_MATCH = false` | `invariant(State::confirmed_is_truthful)` | 151 | 276 | 4 |
| `no_confirm_owner_check` | `CHECK_CONFIRM_OWNER = false` | `invariant(State::confirmed_is_truthful)` | 221 | 398 | 4 |
| `no_single_reminder_per_call` | `CHECK_SINGLE_REMINDER_PER_CALL = false` | `invariant(State::one_call_at_most_one_reminder)` | 14 | 32 | 3 |
| `lost_reply_coerced_to_refused` | `PRESERVE_UNKNOWN_ON_LOSS = false` | `invariant(State::refused_is_truthful)` | 3 | 3 | 2 |
| `failed_update_coerced_to_refused` | `FAILED_UPDATE_OUTCOME = Refused` | `invariant(State::refused_is_truthful)` | 4 | 4 | 2 |
| `failed_update_coerced_to_confirmed` | `FAILED_UPDATE_OUTCOME = Confirmed` | `invariant(State::confirmed_is_truthful)` | 4 | 4 | 2 |
| `witness_retry_after_loss` | Adds `State::no_recovery_yet` | `invariant(State::no_recovery_yet)` | 311 | 570 | 4 |
| `witness_retry_after_failed_update` | Adds `State::no_retry_after_fail_yet` | `invariant(State::no_retry_after_fail_yet)` | 49 | 68 | 3 |

### Induction proof

`spock prove spec --model safe --no-cache` runs via Spock 0.18.0 (its in-process EPR solver plus Z3 from `pkgs.z3` in the default Nix dev shell and the CI `test` job when an obligation or CTI falls back to Z3) and discharges 140/140 inductive obligations (`0` failed, `0` unknown, `unchecked: []`) on the finite-domain `safe` model: all 8 `inductive` invariants across `init` and every step, implication of all 6 declared `invariants`, and the `closed_stays_closed` step property across every step. `spock prove` exits non-zero when an obligation fails (`1`, or `12` with `--ignore-expect`), is incomplete/unknown (`15`), or Z3 is needed and absent (`150`).

### Limits (`not-checked`)

- Deployed D1 persistence, concurrent transactions beyond the modeled `UPDATE` and `SELECT` split, and two or more simultaneous callers paused before `SELECT` remain `not-checked` by this model.
- Liveness under fairness and unbounded-domain proof (abstract `Member`, `Reminder`, and `Call` without finite sets) remain `not-checked`.
- Trace replay (`spock trace`) from live runtime runs into `ReminderCancel.spock` remains `not-checked`. Runtime twin tests live in `apps/bot/test/personal-reminders-contract.test.ts` and `apps/bot/test/reminders.test.ts`.
