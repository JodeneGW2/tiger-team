import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import type { ResolvedRecipe } from "../../src/capabilities/auction.ts";
import { runEffect, strictFields } from "../../src/capabilities/contract.ts";
import { GameLookup, RecipeLookup, gameLookup, recipeMaterials, recipeMaterialsContract } from "../../src/capabilities/game-lookup.ts";

import { runCapability as run, withFakeOperation } from "../run-effect.ts";

it.effect("game_lookup and recipe_materials runEffect preserve lenient defaults, quantity coercion, and strict outputs", () =>
  withFakeOperation(Effect.gen(function* () {
    const lookupCalls: (readonly [string, string])[] = [];

    const lookupServices = Context.make(GameLookup, {
      lookup: (name, kind) => Effect.sync(() => {
        lookupCalls.push([name, kind]);

        return { source: "Wowhead Forever database", matches: [{ kind: "spell" as const, id: 1, name, url: "https://www.wowhead.com/forever/spell=1" }] };
      }),
    });

    const fixtureRecipe: ResolvedRecipe = {
      basis: "in_game_scan",
      source: "scan",
      name: "Flask of the Titans",
      recipe: { name: "Flask of the Titans", profession: "alchemy", recipeId: 17635, scannedAt: "2026-11-26" },
      makes: "Flask of the Titans",
      reagents: [{ item: "Gromsblood", itemId: 8846, count: 2 }],
      note: "note",
    };

    const recipeCalls: string[] = [];

    const recipeServices = Context.make(RecipeLookup, {
      resolve: name => Effect.sync(() => {
        recipeCalls.push(name);

        return fixtureRecipe;
      }),
    });

    const missingLookup = { matches: [], error: "Give the name of a spell, item, quest or NPC." };
    const missingRecipe = { error: "Give the name of a craft or the item it makes." };

    assert.deepEqual(yield* Effect.result(runEffect(gameLookup, { name: "!!!" }, lookupServices)), Result.fail(missingLookup));
    assert.deepEqual(yield* Effect.result(runEffect(recipeMaterials, { recipe: "Recipe: !!!" }, recipeServices)), Result.fail(missingRecipe));
    assert.equal(lookupCalls.length, 0);
    assert.equal(recipeCalls.length, 0);

    const lookupRun = yield* Effect.promise(() => run(gameLookup, { name: "<@9> Pain Suppression!!", kind: "bogus", member: "private-name" }, lookupServices));
    const lookupEff = yield* Effect.result(runEffect(gameLookup, { name: "<@9> Pain Suppression!!", kind: "bogus", member: "private-name" }, lookupServices));
    assert.deepEqual(lookupEff, lookupRun);
    assert.ok(Result.isSuccess(lookupRun));
    assert.deepEqual(lookupCalls, [["9 Pain Suppression", "any"], ["9 Pain Suppression", "any"]]);

    const recipeEff = yield* Effect.result(runEffect(recipeMaterials, { recipe: "Recipe: Flask of the Titans", quantity: "3" }, recipeServices));
    assert.ok(Result.isSuccess(recipeEff) && recipeEff.success.quantity === 3);
    assert.deepEqual(recipeCalls, ["Flask of the Titans"]);

    const encodeRecipeOut = Schema.encodeUnknownSync(recipeMaterialsContract.output, strictFields);
    assert.throws(() => encodeRecipeOut({ ...recipeEff.success, extra: true }), Schema.isSchemaError);
  })));

it.effect("game_lookup and recipe_materials runEffect propagate faults and LeaseLost without swallowing", () =>
  withFakeOperation(Effect.gen(function* () {
    for (const fault of [new Error("synthetic-fault"), new LeaseLost("lease lost")]) {
      const badLookup = Context.make(GameLookup, { lookup: () => Effect.promise(() => Promise.reject(fault)) });
      const badRecipe = Context.make(RecipeLookup, { resolve: () => Effect.promise(() => Promise.reject(fault)) });

      const lookupExit = yield* Effect.exit(runEffect(gameLookup, { name: "Innervate" }, badLookup));
      assert.ok(Exit.isFailure(lookupExit) && Cause.squash(lookupExit.cause) === fault);

      const recipeExit = yield* Effect.exit(runEffect(recipeMaterials, { recipe: "Flask of the Titans" }, badRecipe));
      assert.ok(Exit.isFailure(recipeExit) && Cause.squash(recipeExit.cause) === fault);
    }
  })));
