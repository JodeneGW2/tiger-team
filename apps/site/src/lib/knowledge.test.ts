import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCopy } from "./copy.ts";
import { buildSiteKnowledge } from "./knowledge.ts";

function fixtureCopy(inviteTime: string) {
  return parseCopy([
    "raiding.title: How we raid",
    "raiding.lede: We prepare together.",
    "raiding.week.heading: The week",
    `raiding.week.3: Wednesday and Sunday :: Invites start at ${inviteTime} Central.`,
    "role.raid-lead.title: Raid Lead",
    "role.raid-lead.where: One raid seat.",
    "role.raid-lead.summary: The Raid Lead joins the plans.",
    "role.raid-lead.responsibilities: Build the roster and name backups.",
    "role.raid-lead.expect: Review each raid.",
    "role.raid-lead.apply: Apply on the website.",
    "facts.first.value: Wednesday, December 9",
    "roles.structure.4: Twenty raid seats :: Two tanks and four healers.",
    "apply.age.help: We only accept applicants who are 18 or older.",
    "home.fit.heading: Before you apply",
    "home.fit.1: We are not a world-first guild.",
    "home.stand.1: Work and family come first.",
  ].join("\n"));
}

const POLICY = '<p>Terms used here.</p><h2>1. Scope</h2><p>Applies to guild loot.</p><h2>2. Ties</h2><p>When credit is equal, the earlier turn wins.</p>';

test("public knowledge uses page copy, role posts, and policy anchors", () => {
  const knowledge = buildSiteKnowledge(fixtureCopy("7:45 pm"), POLICY);

  assert.ok(knowledge.some(section => section.url === "/raiding" && section.text.includes("Invites start at 7:45 pm Central")));
  assert.ok(knowledge.some(section => section.url === "/roles/raid-lead" && section.text.includes("Build the roster and name backups")));
  assert.ok(knowledge.some(section => section.url === "/loot-system" && section.text.includes("raid drop")));
  assert.ok(knowledge.every(section => !section.text.includes("First raid")));
  assert.ok(knowledge.some(section => section.url === "/team" && section.text.includes("Twenty raid seats: Two tanks")));
  assert.ok(knowledge.some(section => section.title === "Before you apply" && section.text === "We are not a world-first guild.\n\nWork and family come first."));
  assert.ok(knowledge.some(section => section.url === "/apply" && section.text.includes("18 or older")));
  assert.ok(knowledge.some(section => section.url === "/loot-system/rules#policy-2" && section.text.includes("earlier turn wins")));
});

test("new copy changes generated knowledge without a bot edit", () => {
  const original = buildSiteKnowledge(fixtureCopy("7:45 pm"), POLICY);
  const changed = buildSiteKnowledge(fixtureCopy("7:30 pm"), POLICY);

  assert.ok(original.some(section => section.text.includes("7:45 pm Central")));
  assert.ok(changed.some(section => section.text.includes("7:30 pm Central")));
  assert.equal(changed.some(section => section.text.includes("7:45 pm Central")), false);
});
