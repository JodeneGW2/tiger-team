import assert from "node:assert/strict";
import { test } from "node:test";
import { dateLabel, dutyCode, dutyLabel, minutesLabel, rankLabel, roleLabel, sentenceLabel, signupStateLabel, specClassLabel } from "../src/labels.ts";

test("stored codes read as full, capitalized words", () => {
  assert.equal(rankLabel("gm"), "Guild Master");
  assert.equal(dutyLabel("recruitment"), "Recruitment Officer");
  assert.equal(dutyLabel("loot"), "Loot & Gear Officer");
  assert.equal(roleLabel("ranged"), "Ranged DPS");
  assert.equal(signupStateLabel("in"), "Signed up");
  assert.equal(specClassLabel("beast mastery", "hunter"), "Beast Mastery Hunter");
  assert.equal(sentenceLabel("left_early"), "Left early");
  assert.equal(minutesLabel(30), "30 minutes");
  assert.equal(dateLabel("2026-09-23"), "Wednesday, September 23");
});

test("a duty can be typed by its full name or its code", () => {
  assert.equal(dutyCode("Recruitment Officer"), "recruitment");
  assert.equal(dutyCode(" raid lead "), "raid_lead");
  assert.equal(dutyCode("loot"), "loot");
});
