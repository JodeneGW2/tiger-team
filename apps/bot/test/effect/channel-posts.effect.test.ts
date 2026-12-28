import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { ChannelPostDrafts, MAX_TEXT, postToChannelAction, type ChannelPostDraftJobs } from "../../src/capabilities/channel-posts.ts";
import { InvalidInput, runEffect } from "../../src/capabilities/contract.ts";
import { withFakeOperation } from "../run-effect.ts";

const PROFESSIONS = "300000000000000102";

const PREVIEW_MESSAGE = "The preview is in this chat with Post, Edit and Discard buttons. Nothing is posted until an officer presses Post.";

function unexpected(): never {
  return assert.fail("The action called a job before the required check.");
}

function draftServices(over: Partial<ChannelPostDraftJobs> = {}, callId?: string): Context.Context<ChannelPostDrafts> {
  return Context.make(ChannelPostDrafts, {
    configured: true,
    callId,
    officer: () => Effect.succeed(true),
    target: () => Effect.succeed({ ok: true, channel: { id: PROFESSIONS, name: "professions" }, audience: "public" }),
    privacyClass: () => undefined,
    previewAudience: () => Effect.succeed("dm"),
    saveAndPreview: unexpected,
    ...over,
  });
}

it.effect("postToChannelAction runEffect rejects invalid input, trims preview fields, and preserves defects", () =>
  withFakeOperation(Effect.gen(function* () {
    const neverCalled = draftServices({ officer: unexpected, target: unexpected });

    for (const bad of [
      {},
      { channel: "   ", text: "Hello" },
      { channel: "x".repeat(101), text: "Hello" },
      { channel: "professions", text: "   " },
      { channel: "professions", text: "x".repeat(MAX_TEXT + 1) },
      { channel: "professions", text: "Hello", pingEveryone: null },
      { channel: "professions", text: "Hello", extra: true },
      { channel: "professions", text: "Hello", ["__proto__"]: {} },
    ]) {
      const viaEffect = yield* Effect.result(runEffect(postToChannelAction, bad, neverCalled));

      assert.ok(Result.isFailure(viaEffect) && viaEffect.failure instanceof InvalidInput, JSON.stringify(bad));
    }

    const recorded: { readonly callId: string; readonly channel: string; readonly text: string; readonly ping: boolean; readonly audience: string }[] = [];
    const wantedSeen: string[] = [];

    const capture: Partial<ChannelPostDraftJobs> = {
      officer: () => Effect.succeed(true),
      target: wanted => {
        wantedSeen.push(wanted);

        return Effect.succeed({ ok: true, channel: { id: PROFESSIONS, name: "professions" }, audience: "public" });
      },
      saveAndPreview: (callId, channel, text, ping, audience) => {
        recorded.push({ callId, channel, text, ping, audience });

        return Effect.succeed({ outcome: "shown", id: 42 });
      },
    };

    const explicit = yield* runEffect(postToChannelAction, { channel: "  professions  ", text: "  Flasks  " }, draftServices(capture, "call-42"));
    assert.deepEqual(explicit, { outcome: "preview", id: 42, channel: "#professions", message: PREVIEW_MESSAGE });
    assert.deepEqual(wantedSeen, ["professions"]);
    assert.deepEqual(recorded, [{ callId: "call-42", channel: PROFESSIONS, text: "Flasks", ping: false, audience: "public" }]);

    const defect = new Error("channel-post-defect");
    const broken = draftServices({ saveAndPreview: () => Effect.die(defect) });
    const exit = yield* Effect.exit(runEffect(postToChannelAction, { channel: "professions", text: "Boom" }, broken));
    assert.equal(Exit.isFailure(exit) && Cause.squash(exit.cause) === defect, true);
  })));
