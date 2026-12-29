import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClaimGroupName } from "@tiger/core/quartermaster";
import { formatLootReason, groupLootByNight, lootItemCountLabel, lootNightKey, type PublicLootEntry } from "./loot-log.ts";

function entry(overrides: Partial<PublicLootEntry> = {}): PublicLootEntry {
  return {
    item_id: 12345,
    item_name: "Test Blade",
    boss: null,
    character_first_name: "Alder",
    character_last_name: "Stone",
    raid_date: "2026-12-17T02:30:00Z",
    reason: null,
    kind: "need",
    ...overrides,
  };
}

test("groupLootByNight groups entries by guild raid date and hides Boss when all bosses are empty", () => {
  const entries = [
    entry({ item_name: "First Drop", raid_date: "2026-12-17T03:45:00Z" }),
    entry({ item_name: "Second Drop", raid_date: "2026-12-17T02:15:00Z", boss: "   " }),
    entry({ item_name: "Earlier Drop", raid_date: "2026-12-14T02:30:00Z" }),
  ];

  const view = groupLootByNight(entries);

  assert.equal(view.showBoss, false);
  assert.equal(view.nights.length, 2);
  assert.equal(view.nights[0]?.key, "2026-12-16");
  assert.equal(view.nights[0]?.label, "Wednesday, December 16, 2026");
  assert.equal(view.nights[0]?.entries.length, 2);
  assert.equal(view.nights[1]?.key, "2026-12-13");
  assert.equal(view.nights[1]?.label, "Sunday, December 13, 2026");
  assert.equal(view.nights[1]?.entries.length, 1);
  assert.equal(lootItemCountLabel(1), "1 item");
  assert.equal(lootItemCountLabel(2), "2 items");
  assert.equal(lootNightKey("2026-12-17T02:30:00Z"), "2026-12-16");
});

test("groupLootByNight shows Boss when at least one row has boss data", () => {
  const view = groupLootByNight([
    entry({ boss: null }),
    entry({ boss: "Archimonde" }),
  ]);

  assert.equal(view.showBoss, true);
});

test("formatLootReason shortens Quartermaster machine sentences across all six claim groups without altering manual reasons", () => {
  const groups: readonly ClaimGroupName[] = [
    "main",
    "offspec",
    "qualified main",
    "recruit main",
    "qualified offspec",
    "recruit offspec",
  ];

  for (const group of groups) {
    assert.equal(
      formatLootReason(`Quartermaster: Wins: the only claim in its group, so the item is free. No credit or turn changes. ${group} group, 1 claimant. The addon saw the delivery.`),
      "Only claim, so it was free",
      group,
    );
    assert.equal(
      formatLootReason(`Quartermaster: Wins: highest credit. ${group} group, 8 claimants. The addon saw the delivery.`),
      "Highest credit of 8 claims",
      group,
    );
    assert.equal(
      formatLootReason(`Quartermaster: Wins: equal credit, earlier turn. ${group} group, 3 claimants. The addon saw the delivery.`),
      "Earlier turn, 3 claims",
      group,
    );
  }

  assert.equal(
    formatLootReason("Quartermaster: published Legendary assignment for Alder Stone. No credit or turn changed. The addon saw the delivery."),
    "Published Legendary assignment",
  );
  assert.equal(
    formatLootReason("Quartermaster: published Legendary assignment for Alder Stone. No credit or turn changed. The addon saw the delivery. The member was absent when the loot opened, and got the item after joining."),
    "Published Legendary assignment, delivered after joining",
  );
  assert.equal(formatLootReason("Officer correction after raid."), "Officer correction after raid.");
  assert.equal(formatLootReason(null), "—");
  assert.equal(formatLootReason("   "), "—");
});
