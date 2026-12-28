import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { InvalidInput, runEffect } from "../../src/capabilities/contract.ts";
import {
  PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE,
  ProfileSettingsAccess,
  ProfileSettingsCommitUnknown,
  ProfileSettingsRequest,
  profileSettings,
  type ProfileSettingsSource,
} from "../../src/capabilities/profile-settings.ts";

const OWNER = "420000000000000001";

function makeServices(source: ProfileSettingsSource, authorize: ProfileSettingsAccess["Service"]["authorize"]) {
  return Context.make(ProfileSettingsRequest, { source }).pipe(Context.add(ProfileSettingsAccess, { authorize }));
}

it.effect("profileSettings runEffect maps commit failure to unknown_commit without exposing cause", () =>
  Effect.gen(function* () {
    const commitResult = yield* Effect.result(runEffect(
      profileSettings,
      { timezone: "UTC", surveys: "off" },
      makeServices("chat", () => Effect.succeed({
        memberId: OWNER,
        save: () => Effect.fail(new ProfileSettingsCommitUnknown({ message: PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE })),
      })),
    ));

    assert.ok(Result.isFailure(commitResult) && !(commitResult.failure instanceof InvalidInput));
    assert.deepEqual(commitResult.failure, {
      outcome: "unknown_commit",
      source: "chat",
      message: PROFILE_SETTINGS_UNKNOWN_COMMIT_MESSAGE,
    });
    assert.equal("cause" in commitResult.failure, false);
  }));
