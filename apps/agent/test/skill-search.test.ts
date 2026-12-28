import assert from "node:assert/strict";
import { test } from "node:test";
import { agentSkillCatalog } from "../../bot/src/agent-skills.ts";
import { findSkills } from "../src/skill-search.ts";

const MEMBER: ReadonlyArray<readonly [string, string]> = [
  ["what did writhing agony tick for", "raid-logs"],
  ["check first deaths on pull 4", "raid-logs"],
  ["healer mana on archimonde", "raid-logs"],
  ["can you make my healing better", "raid-logs"],
  ["help me heal better", "raid-logs"],
  ["am I overhealing", "raid-logs"],
  ["why do i keep going oom", "raid-logs"],
  ["how did I tank", "raid-logs"],
  ["why did I die as tank", "raid-logs"],
  ["no more dms about raid", "raid-and-roster"],
  ["stop dming me about raid signups", "raid-and-roster"],
  ["turn the signup reminders back on", "raid-and-roster"],
  ["when is the next raid and am i signed up", "raid-and-roster"],
  ["start a work order for 2 runecloth bags", "guild-crafts"],
  ["who can craft a flask of the titans", "guild-crafts"],
  ["how many herbs does a batch of flasks need", "guild-crafts"],
  ["make a poll for raid night wednesday or thursday", "polls"],
  ["who died the most on rage winterchill", "raid-logs"],
  ["who applied judgement of the crusader in our pulls", "raid-logs"],
  ["did anyone use amplify magic on this boss", "raid-logs"],
  ["who kept judgement of the crusader up on the kathris pulls", "raid-logs"],
  ["how many wipes did we have on kael last night", "raid-logs"],
  ["how do i sync the ingame app with strategies posted in discord", "raid-tools-guide"],
  ["what is the confirmed strategy for vashj", "raid-strategy-plans"],
];

const OFFICER: ReadonlyArray<readonly [string, string]> = [
  ["i am the loot master tonight set me up", "officer-loot-awards"],
  ["pin that message", "discord-channels"],
  ["unpin the old rules post in rules", "discord-channels"],
  ["rename the channel and move it under raids", "discord-channels"],
  ["give me a link code for the loot addon uploader", "officer-loot-awards"],
  ["put my held loot events in the onyx raid", "officer-loot-awards"],
  ["record the fixture blade for zephyr from anetheron", "officer-loot-awards"],
  ["link this log to last night's raid", "officer-raid-logs"],
  ["turn off the live pull analysis", "officer-raid-logs"],
  ["replace the missing healer and keep one in each group", "officer-raid-nights"],
  ["roster substitutions for sunday", "officer-raid-nights"],
  ["view group assignments for sunday", "officer-raid-nights"],
  ["show raid groups for sunday", "officer-raid-nights"],
  ["post a call out in professions for gbank deposits", "channel-posts"],
];

const top = (officer: boolean, query: string, limit = 3): string[] => findSkills(agentSkillCatalog(officer), query, limit).map(skill => skill.name);

test("a realistic member question finds its skill among the first three", () => {
  for (const [question, name] of MEMBER) assert.ok(top(false, question).includes(name), `${question}: ${top(false, question).join(", ")}`);
});

test("a realistic officer question finds its skill among the first three", () => {
  for (const [question, name] of OFFICER) assert.ok(top(true, question).includes(name), `${question}: ${top(true, question).join(", ")}`);
});

test("a member search never shows an officer skill", () => {
  const member = new Set(agentSkillCatalog(false).map(skill => skill.name));

  for (const [question] of OFFICER) for (const name of top(false, question, 12)) assert.ok(member.has(name), `${question}: ${name}`);
});

test("ordinary search finds log questions and addon help when Jev skips a short question or gives no hint", () => {
  for (const officer of [false, true]) {
    for (const question of ["JoW uptime", "who kept JoW up on Kathris", "who kept Judgement of Wisdom up", "what killed us on Vashj"]) {
      assert.equal(top(officer, question)[0], "raid-logs", question);
    }

    assert.equal(top(officer, "how do I get my addon to show plans")[0], "raid-tools-guide");
  }
});

test("common raid and addon terms work in both catalogs", () => {
  const queries = [
    ["what does /qm demo do", "raid-tools-guide"],
    ["how do i turn off the cooldown bars in quartermaster", "raid-tools-guide"],
    ["how do i download quartermaster", "loot-guide"],
    ["how do i roll need or offspec in raid", "loot-guide"],
    ["how was my dps on morogrim", "raid-logs"],
    ["show my parses from sunday", "raid-logs"],
    ["who missed interrupts on vashj", "raid-logs"],
    ["who dispelled poison on hydross", "raid-logs"],
    ["best in slot trinkets for holy priest", "member-loot-gear"],
    ["what mats do i need for spellstrike hood", "guild-crafts"],
  ] as const;

  for (const officer of [false, true]) {
    assert.deepEqual(queries.filter(([question, name]) => !top(officer, question).includes(name)), []);
  }

  assert.ok(top(true, "wcl link").includes("officer-raid-logs"));
});

test("officer group assignments, substitutions and viewing groups rank above the general raid roster", () => {
  for (const question of [
    "show both groups again",
    "draft the raid plan",
    "show raid groups for sunday",
    "view group assignments for sunday",
    "roster substitutions for sunday",
    "replace a missing healer and balance raid groups",
  ]) {
    assert.equal(top(true, question)[0], "officer-raid-nights", question);
  }

  for (const officer of [false, true]) {
    for (const question of ["check the general raid roster", "who signed up for sunday", "who is healing the raid"]) {
      assert.equal(top(officer, question)[0], "raid-and-roster", `${officer ? "officer" : "member"}: ${question}`);
    }
  }
});
