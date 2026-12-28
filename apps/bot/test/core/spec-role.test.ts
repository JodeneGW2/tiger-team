import assert from "node:assert/strict";
import { test } from "node:test";
import { specRole } from "@tiger/core/character-classes";

test("Survival hunters use Melee; the other hunter specs use Ranged", () => {
  assert.equal(specRole("hunter", "survival"), "melee");
  assert.equal(specRole("hunter", "beast mastery"), "ranged");
  assert.equal(specRole("hunter", "marksmanship"), "ranged");
});
