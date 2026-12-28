import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import {
  MemberCharacters,
  MemberSettings,
  manageMyCharactersAction,
  setMySettingsAction,
  type CharacterSummary,
  type MemberCharactersJobs,
} from "../../src/capabilities/characters.ts";
import { InvalidInput, runEffect } from "../../src/capabilities/contract.ts";
import type { CharacterMutationResult, ExpectedCharacter } from "../../src/stores/member-command-store.ts";
import { characterVersion } from "../../src/stores/member-policy.ts";
import { withFakeOperation } from "../run-effect.ts";

function unexpected(): never {
  return assert.fail("The action called a job before the input check.");
}

it.effect("character and settings capabilities cover runEffect validation, news updates, and character updates", () =>
  withFakeOperation(Effect.gen(function* () {
    const unusedSettings = Context.make(MemberSettings, { profileSettings: unexpected, news: unexpected, goalMessages: unexpected, profile: unexpected });

    for (const bad of [{}, { timezone: "ab" }, { memory: "off" }, { forget: "all" }, { timezone: "UTC", extra: true }] as const) {
      const failedEffect = yield* Effect.result(runEffect(setMySettingsAction, bad, unusedSettings));
      assert.ok(Result.isFailure(failedEffect) && failedEffect.failure instanceof InvalidInput);
    }

    const newsOnly = yield* runEffect(setMySettingsAction, { newsPing: "off" }, Context.make(MemberSettings, {
      profileSettings: unexpected,
      news: choice => Effect.succeed({ outcome: "saved", message: `News ${choice}.` }),
      goalMessages: unexpected,
      profile: () => Effect.succeed({ rank: "raider", duties: [], timezone: "America/Chicago", surveyOptIn: true, signupReminders: false }),
    }));

    assert.deepEqual(newsOnly, {
      outcome: "saved",
      saved: ["News off."],
      results: { newsPing: { outcome: "saved", message: "News off." } },
      timezone: "America/Chicago",
      surveys: "on",
      signupReminders: "off",
    });

    const unusedCharacters = Context.make(MemberCharacters, {
      verify: unexpected, active: unexpected, find: unexpected, main: unexpected, choose: unexpected,
      add: unexpected, promote: unexpected, remove: unexpected, list: unexpected,
    });

    for (const bad of [{}, { action: "fly" }, { action: "add", name: "ab", class: "rogue", spec: "subtlety" }, { action: "main", characterId: 0, readToken: "t" }, { action: "remove", characterId: 1, readToken: "t", extra: 1 }] as const) {
      const failedEffect = yield* Effect.result(runEffect(manageMyCharactersAction, bad, unusedCharacters));
      assert.ok(Result.isFailure(failedEffect) && failedEffect.failure instanceof InvalidInput);
    }

    const existing: ExpectedCharacter = { id: 9, firstName: "Fern", lastName: "Moss", className: "druid", spec: "feral", role: "tank", isMain: false };
    const version = yield* Effect.promise(() => characterVersion(existing));
    const summary: readonly CharacterSummary[] = [{ id: 9, name: "Fern Moss", class: "mage", spec: "frost", role: "ranged", isMain: false }];

    const characters: MemberCharactersJobs = {
      verify: receipt => Effect.succeed(Match.value(receipt).pipe(
        Match.when("good", () => ({ characterId: 9, version })),
        Match.when("stale", () => ({ characterId: 9, version: "old" })),
        Match.orElse(() => null),
      )),
      active: id => Effect.succeed(id === 9 ? existing : null),
      find: () => Effect.succeed(existing),
      main: () => Effect.succeed({ id: 1, name: "Alder Stone" }),
      choose: (_className, value) => Match.value(value).pipe(
        Match.when("frost", () => ({ spec: "frost", role: "ranged" })),
        Match.when("balance", () => ({ spec: "balance", role: "ranged" })),
        Match.orElse(() => ({ spec: "feral", role: "tank" })),
      ),
      add: () => Effect.succeed<CharacterMutationResult>({ outcome: "updated" }),
      promote: () => Effect.succeed<CharacterMutationResult>({ outcome: "main_set" }),
      remove: () => Effect.succeed<CharacterMutationResult>({ outcome: "removed" }),
      list: () => Effect.succeed(summary),
    };

    const services = Context.make(MemberCharacters, characters);

    assert.deepEqual(
      yield* runEffect(manageMyCharactersAction, { action: "add", name: "Fern Moss", class: "mage", spec: "frost", characterId: 9, readToken: "good" }, services),
      { outcome: "updated", message: "Character updated.", characters: summary },
    );
  })));
