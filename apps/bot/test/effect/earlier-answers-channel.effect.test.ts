import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import {
  CHANNEL_NOT_MEMBER_MESSAGE,
  EarlierAnswersRecords,
  earlierAnswers,
  type ChannelMessage,
  type ChannelMessageQuery,
  type PastAnswer,
} from "../../src/capabilities/history.ts";

import { withFakeOperation } from "../run-effect.ts";

const NOW = "2026-12-10T19:00:00.000Z";

const REQUEST_ID = "700000000000099000";

function makeServices(overrides: {
  readonly id?: string;
  readonly now?: string;
  readonly isActiveMember?: () => Effect.Effect<boolean>;
  readonly canRead?: () => Effect.Effect<boolean>;
  readonly answers?: (read: { readonly before: string; readonly since: string; readonly limit: number }) => Effect.Effect<readonly PastAnswer[]>;
  readonly channelMessages?: (read: ChannelMessageQuery) => Effect.Effect<readonly ChannelMessage[]>;
} = {}) {
  return Context.make(EarlierAnswersRecords, {
    id: overrides.id ?? REQUEST_ID,
    isActiveMember: overrides.isActiveMember ?? (() => Effect.succeed(true)),
    canRead: overrides.canRead ?? (() => Effect.succeed(true)),
    answers: overrides.answers ?? (() => Effect.succeed([])),
    channelMessages: overrides.channelMessages ?? (() => Effect.succeed([])),
  }).pipe(Context.add(RequestTime, { now: overrides.now ?? NOW }));
}

it.effect("earlier_answers runEffect refuses a non-member and preserves channel faults", () =>
  withFakeOperation(Effect.gen(function* () {
    const unexpected = () => Effect.die(new Error("unexpected call"));
    const nonMember = makeServices({ isActiveMember: () => Effect.succeed(false), canRead: unexpected, channelMessages: unexpected });
    const nonMemberEffect = yield* Effect.result(runEffect(earlierAnswers, { scope: "channel" }, nonMember));

    assert.ok(Result.isFailure(nonMemberEffect));
    assert.deepEqual(nonMemberEffect.failure, { error: CHANNEL_NOT_MEMBER_MESSAGE });

    const faultError = new Error("synthetic-channel-secret-marker");
    const brokenChannel = makeServices({ canRead: () => Effect.promise(() => Promise.reject(faultError)) });
    const brokenExit = yield* Effect.exit(runEffect(earlierAnswers, { scope: "channel" }, brokenChannel));

    assert.ok(Exit.isFailure(brokenExit));
    assert.equal(Cause.squash(brokenExit.cause), faultError);

    const brokenDefaultExit = yield* Effect.exit(runEffect(earlierAnswers, {}, brokenChannel));

    assert.ok(Exit.isFailure(brokenDefaultExit));
    assert.equal(Cause.squash(brokenDefaultExit.cause), faultError);
  })));
