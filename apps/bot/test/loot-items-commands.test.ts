import assert from "node:assert/strict";
import { test } from "node:test";
import { listText } from "../src/loot-records-ops.ts";
import { mapReply } from "../src/loot-items-ops.ts";

test("must fail: the season mapping reply says where held awards go: they book for an open season and go to the officers for a closed one", () => {
  assert.equal(mapReply("Season 2", { changed: 1, missing: 0, raidIds: [7] }), "Saved. 1 item is in Season 2 now.\nA raid held awards for it. They book now, in the saved order.");
  assert.equal(mapReply("Season 1", { changed: 2, missing: 0, raidIds: [7, 8] }, true), "Saved. 2 items are in Season 1 now.\n2 raids held awards for them. Season 1 is closed, so they go to the officers as a conflict.");
  assert.equal(mapReply("Season 2", { changed: 1, missing: 1, raidIds: [] }), "Saved. 1 item is in Season 2 now.\n1 item was not found. Use the item id, or the exact name of an item that dropped.");
});

test("an incident list is bullets under a title, whole lines only, and says how many it left out", () => {
  const lines = Array.from({ length: 80 }, (_, index) => `#${index + 1} Wrong delivery · Item ${index} · ${"what happened ".repeat(4)}· open`);
  const text = listText("**Open loot incidents**", lines, "None.");

  assert.ok(text.length <= 1_900);
  assert.ok(text.startsWith("**Open loot incidents**\n\n• #1 Wrong delivery"));
  assert.match(text, /\n• #\d+ Wrong delivery · Item \d+ · (what happened ){4}· open\n\+\d+ more$/u);
  assert.equal(listText("**Open loot incidents**", lines.slice(0, 2), "None.").split("\n").length, 4);
  assert.equal(listText("**Open loot incidents**", [], "No open loot incidents."), "No open loot incidents.");
});
