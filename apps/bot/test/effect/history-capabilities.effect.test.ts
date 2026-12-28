import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { runEffect } from "../../src/capabilities/contract.ts";
import { OwnConversation, conversation } from "../../src/capabilities/history.ts";
import {
} from "../../src/capabilities/public-search.ts";

import { withFakeOperation } from "../run-effect.ts";

function unexpected(): never {
  return assert.fail("The action called a job before the required check.");
}

const ID = "300000000000000000";

it.effect("conversation macro history runEffect is lazy", () =>
  withFakeOperation(Effect.gen(function* () {
    const rows = Array.from({ length: 8 }, (_, i) => ({ where: "your own message", at: String(i), text: "/cast Renew" }));
    const services = Context.make(OwnConversation, { id: ID, turns: unexpected, find: unexpected, macros: () => Effect.succeed(rows) });

    const args = { scope: "macros" };
    const pending = runEffect(conversation, args, services);
    assert.ok(Result.isSuccess(yield* Effect.result(pending)));
  })));
