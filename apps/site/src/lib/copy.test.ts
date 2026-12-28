import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCopy, text } from "./copy.ts";

test("parseCopy ignores headings and editorial text, while retaining empty values", () => {
  const copy = parseCopy([
    "# Site copy",
    "This paragraph is editorial text, not site copy.",
    "## Landing",
    "hero.title:  First title  ",
    "hero.empty:",
  ].join("\n"));

  assert.deepEqual([...copy.entries()], [
    ["hero.title", "First title"],
    ["hero.empty", ""],
  ]);
  assert.equal(text(copy, "hero.empty"), "");
});

test("parseCopy lets the last duplicate replace its value without moving its key", () => {
  const copy = parseCopy([
    "first: one",
    "second: two",
    "first: final",
  ].join("\n"));

  assert.deepEqual([...copy.entries()], [
    ["first", "final"],
    ["second", "two"],
  ]);
});
