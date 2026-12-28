import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import {
  ForeverNewsArchive,
  foreverNews,
  type SavedNewsItem,
} from "../../src/capabilities/forever-news.ts";

import { withFakeOperation } from "../run-effect.ts";

const NOW = "2026-11-09T15:00:00.000Z";

it.effect("forever_news runEffect rejects invalid input before handler, and preserves faults", () =>
  Effect.gen(function* () {
    const calls: { start: string; end: string; words: readonly string[]; limit: number }[] = [];

    const row: SavedNewsItem = {
      id: "383800",
      title: "Long",
      excerpt: "x".repeat(450),
      url: "https://example.test/383800",
      publishedAt: NOW,
    };

    const services = Context.make(ForeverNewsArchive, {
      read: (start, end, words, limit) => Effect.sync(() => {
        calls.push({ start, end, words, limit });

        return [row, row];
      }),
      source: id => `src:${id}`,
      published: at => `at:${at}`,
    }).pipe(Context.add(RequestTime, { now: NOW }));

    const viaEffect = yield* Effect.result(withFakeOperation(runEffect(foreverNews, { query: "  one two three four five six  ", limit: 1 }, services)));
    assert.ok(Result.isSuccess(viaEffect));

    const badEffect = yield* Effect.result(withFakeOperation(runEffect(foreverNews, { extra: 1 }, services)));
    assert.ok(Result.isFailure(badEffect) && badEffect.failure instanceof InvalidInput && badEffect.failure.capability === "forever_news");
    assert.equal(calls.length, 1, "invalid direct input must not call archive.read");

    for (const fault of [new Error("archive fault"), new LeaseLost("archive lease lost")]) {
      const broken = Context.make(ForeverNewsArchive, {
        read: () => Effect.promise(() => Promise.reject(fault)),
        source: id => id,
        published: at => at,
      }).pipe(Context.add(RequestTime, { now: NOW }));

      const exit = yield* Effect.exit(withFakeOperation(runEffect(foreverNews, {}, broken)));
      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === fault);
    }
  }));
