import assert from "node:assert/strict";
import { test } from "node:test";
import type { RaidRosterProposal } from "../src/stores/raid-store.ts";
import { proposalLines, rosterReplyText } from "../src/raid-commands.ts";

const member = (id: string, name: string, role: RaidRosterProposal["members"][number]["role"], seat: "main" | "reserve", order: number) => ({ member_id: id, display_name: id, character_id: order, character_name: name, role, seat_kind: seat, seat_order: order, source: "signup" as const });

const proposal = (members: RaidRosterProposal["members"]): RaidRosterProposal => ({ named: false, id: "p", raid_id: 1, created_by: "o", status: "confirmed", expires_at: "2026-12-14T00:00:00Z", created_at: "2026-12-13T00:00:00Z", confirmed_by: "o", confirmed_at: "2026-12-13T01:00:00Z", discord_message: null, members });

test("a roster gives one bold heading for each role and one name for each bullet, and an empty group says None", () => {
  const text = proposalLines(proposal([member("a", "Aldo Tank", "tank", "main", 1), member("b", "Bea Heal", "healer", "main", 2), member("c", "Cy Heal", "healer", "main", 3), member("d", "Dee Bench", "ranged", "reserve", 4)]));

  assert.equal(text, "**Tank**\n• Aldo Tank\n\n**Healer**\n• Bea Heal\n• Cy Heal\n\n**Melee DPS**\nNone\n\n**Ranged DPS**\nNone\n\n**Reserve**\n• Dee Bench");
});

test("a large roster keeps the raid, complete names, member count and officer result", () => {
  const roster = proposal(Array.from({ length: 60 }, (_, i) => member(String(i), `Longname${i} ${"A".repeat(30)}`, "tank", "main", i)));
  const note = "\n\nThe official card was updated.";
  const text = rosterReplyText([{ title: "### Sunday", roster, note }]);
  const shown = text.split("\n").filter(row => row.startsWith("• "));

  assert.ok(text.length <= 2_000);
  assert.ok(text.startsWith("### Sunday\n**Tank**\n• "));
  assert.ok(shown.every(row => row.endsWith("A".repeat(30))));
  assert.ok(text.endsWith(`\n\n+${60 - shown.length} more members${note}`));
});

test("a raid that does not fit is counted separately from the reserves", () => {
  const raid = { title: "### Sunday", roster: proposal(Array.from({ length: 75 }, (_, i) => member(String(i), "Bench Player", "tank", "reserve", i))), note: "" };
  const text = rosterReplyText([raid, { ...raid, title: "### Wednesday" }]);

  assert.ok(text.endsWith("• Bench Player\n\n+1 more raid"));
});
