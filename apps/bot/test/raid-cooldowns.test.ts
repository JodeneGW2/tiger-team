import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RAID_COOLDOWNS, cooldownOf } from "../src/raid-cooldowns.ts";

test("the raid cooldown list is the list of the uploader recap, name for name and kind for kind", () => {
  const go = readFileSync(new URL("../../../tools/qm-uploader/internal/combatlog/parse.go", import.meta.url), "utf8");
  const block = /var raidCooldowns = map\[string\]string\{([\s\S]*?)\n\}/u.exec(go)?.[1];

  assert.ok(block, "the Go map was found");
  const mirrored = Object.fromEntries([...block.matchAll(/"([^"]+)":\s*"([a-z]+)"/gu)].map(match => [match[1], match[2]]));

  assert.ok(Object.keys(mirrored).length >= 10, "the Go list was read");
  assert.deepEqual(RAID_COOLDOWNS, mirrored);
  assert.match(go, /HasPrefix\(nameBytes, \[\]byte\("Soulstone"\)\)[\s\S]{0,40}"bres"/u, "the Go recap still treats every Soulstone name as a battle resurrection");
});

test("a spell name from a log is matched without regard to case, and only by its whole name", () => {
  assert.deepEqual(cooldownOf("tranquility"), { name: "Tranquility", kind: "heal" });
  assert.deepEqual(cooldownOf(" Rebirth "), { name: "Rebirth", kind: "bres" });
  assert.equal(cooldownOf("Rebirth Rank 5"), null);
  assert.deepEqual(cooldownOf("Soulstone Resurrection"), { name: "Soulstone Resurrection", kind: "bres" }, "the Go prefix rule");
  assert.equal(cooldownOf("Create Soulstone"), null);
  assert.equal(cooldownOf("Flash Heal"), null);
});
