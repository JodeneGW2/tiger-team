import assert from "node:assert/strict";
import { it, vi } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { runEffect } from "../../src/capabilities/contract.ts";
import {
  ProfileSettingsAccess,
  ProfileSettingsRequest,
  profileSettings,
} from "../../src/capabilities/profile-settings.ts";

const OWNER = "410000000000000001";

it.effect("profileSettings runEffect saves signupReminders off through the shared handler", () =>
  Effect.gen(function* () {
    const spy = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(profileSettings, "handler")),
      handle => Effect.sync(() => handle.mockRestore()),
    );

    const services = Context.make(ProfileSettingsRequest, { source: "chat" }).pipe(
      Context.add(ProfileSettingsAccess, {
        authorize: () => Effect.succeed({
          memberId: OWNER,
          save: request => Effect.succeed({
            outcome: "saved" as const,
            timezone: request.timezone ?? "America/New_York",
            surveyOptIn: request.surveyOptIn ?? false,
            signupReminders: request.signupReminders ?? true,
          }),
        }),
      }),
    );

    const effectRes = yield* Effect.result(runEffect(profileSettings, { signupReminders: "off" }, services));
    assert.ok(Result.isSuccess(effectRes) && effectRes.success.signupReminders === "off");
    assert.equal(spy.mock.calls.length, 1, "direct runEffect");
  }));
