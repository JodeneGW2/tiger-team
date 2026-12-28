import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import {
  CANCEL_REMINDER_CANCELLED_MESSAGE,
  CANCEL_REMINDER_UNKNOWN_COMMIT_MESSAGE,
  CancelReminderAccess,
  CancelReminderCommitUnknown,
  MyRemindersAccess,
  REMIND_ME_SAVED_MESSAGE,
  REMIND_ME_UNKNOWN_COMMIT_MESSAGE,
  RemindMeAccess,
  RemindMeCommitUnknown,
  cancelReminder,
  myReminders,
  remindMe,
} from "../../src/capabilities/reminders.ts";

const NOW = "2026-11-09T18:00:00.000Z";

it.effect("personal reminder runEffect calls save, cancel, map unknown_commit, and propagate LeaseLost", () =>
  Effect.gen(function* () {
    const savedResult = yield* Effect.result(runEffect(
      remindMe,
      { when: "2026-11-12 20:00", text: " check\nbags " },
      Context.make(RequestTime, { now: NOW }).pipe(Context.add(RemindMeAccess, {
        timing: () => Effect.succeed({ memberZone: "Europe/Berlin" }),
        save: input => {
          assert.deepEqual(input, { body: "check bags", dueAt: "2026-11-12T19:00:00.000Z", zone: "Europe/Berlin", zoneSource: "saved", now: NOW });

          return Effect.succeed({ kind: "saved", zoneSource: input.zoneSource, reminder: { id: "rem-0001", body: input.body, dueAt: input.dueAt, timeZone: input.zone } });
        },
      })),
    ));

    assert.ok(Result.isSuccess(savedResult));
    assert.deepEqual(savedResult.success, {
      outcome: "saved",
      reminder: { reminderId: "rem-0001", text: "check bags", due: "Thursday, November 12, 2026 at 8:00 PM GMT+1", discordTime: "<t:1794510000:F>", timeZone: "Europe/Berlin" },
      zoneUsed: "the time zone saved in the member's /me settings",
      message: REMIND_ME_SAVED_MESSAGE,
    });

    const cancelledResult = yield* Effect.result(runEffect(
      cancelReminder,
      { reminderId: "rem-0001" },
      Context.make(RequestTime, { now: NOW }).pipe(Context.add(CancelReminderAccess, {
        cancel: (id, now) => {
          assert.equal(id, "rem-0001");
          assert.equal(now, NOW);

          return Effect.succeed(true);
        },
      })),
    ));

    assert.ok(Result.isSuccess(cancelledResult));
    assert.deepEqual(cancelledResult.success, { outcome: "cancelled", message: CANCEL_REMINDER_CANCELLED_MESSAGE });

    const directUnknown = yield* Effect.result(runEffect(
      remindMe,
      { when: "in 1 hour", text: "x" },
      Context.make(RequestTime, { now: NOW }).pipe(Context.add(RemindMeAccess, {
        timing: () => Effect.succeed({ memberZone: null }),
        save: () => Effect.fail(new RemindMeCommitUnknown({ message: REMIND_ME_UNKNOWN_COMMIT_MESSAGE })),
      })),
    ));

    assert.ok(Result.isFailure(directUnknown) && "outcome" in directUnknown.failure && directUnknown.failure.outcome === "unknown_commit");

    const directCancelUnknown = yield* Effect.result(runEffect(
      cancelReminder,
      { reminderId: "r1" },
      Context.make(RequestTime, { now: NOW }).pipe(Context.add(CancelReminderAccess, {
        cancel: () => Effect.fail(new CancelReminderCommitUnknown({ message: CANCEL_REMINDER_UNKNOWN_COMMIT_MESSAGE })),
      })),
    ));

    assert.ok(Result.isFailure(directCancelUnknown) && "outcome" in directCancelUnknown.failure && directCancelUnknown.failure.outcome === "unknown_commit");

    const leaseError = new LeaseLost("run closed");

    const defectExit = yield* Effect.exit(runEffect(myReminders, null, Context.make(MyRemindersAccess, {
      read: () => Effect.die(leaseError),
    })));

    assert.ok(Exit.isFailure(defectExit) && Cause.squash(defectExit.cause) === leaseError);
  }));
