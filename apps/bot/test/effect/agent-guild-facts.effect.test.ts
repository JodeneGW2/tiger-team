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
  GuildFactsRecords,
  guildFacts,
  type GuildFactsCaller,
  type GuildFactsInput,
} from "../../src/capabilities/guild-facts.ts";

import { withFakeOperation } from "../run-effect.ts";

it.effect("guild_facts runEffect rejects invalid input and preserves faults", () =>
  withFakeOperation(Effect.gen(function* () {
    const now = "2026-12-16T12:00:00.000Z";
    const unexpected = () => Effect.die(new Error("unexpected read"));

    const emptyRaids = { totals: { raidsHeld: 0, raidsUpcoming: 0, raidsCancelled: 0, firstRaid: null, latestRaid: null }, upcoming: [], past: [], bosses: [] };
    const emptyRoster = { members: [], nextOffset: null };

    const emptyMembers = {
      activeRaidRosterCount: 0,
      activeRaidRosterRoleCounts: { tank: 0, healer: 0, melee: 0, ranged: 0, unrecorded: 0 },
      rankCounts: [],
      note: "note",
      crewCounts: [],
      joinedInWindow: [],
      leftInWindow: 0,
      trials: [],
    };

    const seen: ({ readonly input: GuildFactsInput } | { readonly input: GuildFactsInput; readonly flag: boolean })[] = [];

    const record = <T>(entry: (typeof seen)[number], value: T) => Effect.sync(() => {
      seen.push(entry);

      return value;
    });

    const makeServices = (overrides: {
      readonly caller?: () => Effect.Effect<GuildFactsCaller | null>;
      readonly roster?: () => Effect.Effect<typeof emptyRoster>;
      readonly raids?: () => Effect.Effect<typeof emptyRaids>;
      readonly members?: () => Effect.Effect<typeof emptyMembers>;
    } = {}) => Context.make(GuildFactsRecords, {
      caller: overrides.caller ?? (() => Effect.succeed({ rank: "raider", lead: 0 })),
      roster: overrides.roster ?? (input => record({ input: { ...input } }, emptyRoster)),
      raids: overrides.raids ?? ((input, flag) => record({ input: { ...input }, flag }, emptyRaids)),
      members: overrides.members ?? ((input, flag) => record({ input: { ...input }, flag }, emptyMembers)),
    }).pipe(Context.add(RequestTime, { now }));

    const guarded = makeServices({ caller: unexpected });

    for (const invalid of [
      null,
      {},
      { topic: "loot" },
      { topic: "quotes" },
      { topic: "channel" },
      { topic: "roster", query: "Alder" },
      { topic: "roster", days: 7 },
      { topic: "roster", offset: -1 },
      { topic: "roster", offset: Number.MAX_SAFE_INTEGER + 1 },
      { topic: "roster", limit: 41 },
      { topic: "raids", offset: 0 },
      { topic: "raids", days: 0 },
      { topic: "raids", days: 366 },
      { topic: "raids", days: 1.5 },
      { topic: "raids", limit: 0 },
      { topic: "raids", query: "x".repeat(121) },
      { topic: "raids", extra: 1 },
    ]) {
      const viaEffect = yield* Effect.result(runEffect(guildFacts, invalid, guarded));
      assert.ok(Result.isFailure(viaEffect) && viaEffect.failure instanceof InvalidInput && viaEffect.failure.capability === "guild_facts", JSON.stringify(invalid));
    }

    const nonMember = makeServices({ caller: () => Effect.succeed(null), roster: unexpected, raids: unexpected, members: unexpected });
    const refusedEffect = yield* Effect.result(runEffect(guildFacts, { topic: "raids" }, nonMember));
    assert.ok(Result.isFailure(refusedEffect));

    const base = makeServices();
    const rosterEffect = yield* Effect.result(runEffect(guildFacts, { topic: "roster" }, base));
    assert.ok(Result.isSuccess(rosterEffect));
    assert.deepEqual(seen, [{ input: { topic: "roster", offset: 0, limit: 40 } }]);

    for (const fault of [new Error("synthetic-facts-secret"), new LeaseLost("facts lease lost")]) {
      for (const broken of [
        makeServices({ caller: () => Effect.promise(() => Promise.reject(fault)) }),
        makeServices({ roster: () => Effect.promise(() => Promise.reject(fault)) }),
      ]) {
        const exit = yield* Effect.exit(runEffect(guildFacts, { topic: "roster" }, broken));
        assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === fault);
      }
    }
  })));
