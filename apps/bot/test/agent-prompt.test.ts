import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { agentRules, agentSystem, cardRules } from "../src/agent-prompt.ts";
import { cardComposerInstructions } from "../src/card-composer.ts";
import { readSkillTool, skillIndex, skillsFor, skillsWithCartridges, SKILL_REFERENCES } from "../src/agent-skills.ts";
import { runPure } from "./run-effect.ts";
import { BOT_CARTRIDGES } from "../src/cartridges.ts";
import { assertCartridgeRuntimesMatch } from "../src/cartridges-runtime.ts";
import { createCartridgeRegistry, defineCartridgeDefinition, defineCartridgeRuntime, type BotCartridgeDefinition, type CartridgeAudience } from "../src/cartridges/types.ts";
import { defineContract, strictFields } from "../src/capabilities/contract.ts";
import { strictParameters } from "../src/capabilities/effect-parameters.ts";
import type { Chat } from "../src/capabilities/chat-tool.ts";
import type { ToolAccess } from "../src/agent-tool-registry.ts";

const OFFICER_ACCESS = { access: "read", who: "officer", where: "officers", private: true } as const satisfies ToolAccess;

const syntheticInput = Schema.Struct({ scope: Schema.optionalKey(Schema.String) });

const syntheticOfficerAuditContract = defineContract({
  name: "synthetic_officer_audit",
  description: "Synthetic officer audit contract.",
  access: OFFICER_ACCESS,
  parameters: strictParameters(syntheticInput),
  chat: { arguments: "optional", invalid: "Invalid." } as const satisfies Chat,
  decodeOptions: strictFields,
  input: syntheticInput,
  output: Schema.Struct({ ok: Schema.Boolean }),
  failure: Schema.Never,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

test("defineCartridgeDefinition and createCartridgeRegistry reject activeMemberVisibility on officer cartridges", () => {
  const audience: CartridgeAudience = "officer";

  const officerWithVisibility: BotCartridgeDefinition = {
    id: "synthetic-officer-visibility",
    audience,
    contracts: [syntheticOfficerAuditContract] as const,
    access: { synthetic_officer_audit: OFFICER_ACCESS } as const,
    progress: { synthetic_officer_audit: "Auditing." } as const,
    prompt: {
      sources: { rules: ["- Officer-only secret audit rule."] },
      activeMemberVisibility: ["synthetic_officer_audit results"],
    },
  };

  assert.throws(
    () => defineCartridgeDefinition(officerWithVisibility),
    /activeMemberVisibility/u,
  );

  assert.throws(
    () => createCartridgeRegistry().with(officerWithVisibility),
    /activeMemberVisibility/u,
  );
});

test("officer cartridge prompt rules appear only in officer prompts and never leak into member prompts", () => {
  const officerRule = "- Use synthetic_officer_audit for officer-only internal audits.";

  const officerCartridge = defineCartridgeDefinition({
    id: "synthetic-officer-audit",
    audience: "officer",
    contracts: [syntheticOfficerAuditContract] as const,
    access: { synthetic_officer_audit: OFFICER_ACCESS } as const,
    progress: { synthetic_officer_audit: "Auditing." } as const,
    prompt: {
      sources: { rules: [officerRule] },
    },
  });

  const combined: readonly BotCartridgeDefinition[] = [...BOT_CARTRIDGES, officerCartridge];
  const memberRules = agentRules("member", combined);
  const officerRules = agentRules("officer", combined);
  const memberSystem = agentSystem("{}", "member", combined);
  const officerSystem = agentSystem("{}", "officer", combined);

  assert.equal(memberRules.includes(officerRule), false);
  assert.equal(memberSystem.includes(officerRule), false);
  assert.equal(officerRules.includes(officerRule), true);
  assert.equal(officerSystem.includes(officerRule), true);
  assert.equal(memberRules.includes("member_gear"), true);
  assert.equal(officerRules.includes("member_gear"), true);
});

test("assertCartridgeRuntimesMatch rejects a runtime whose audience differs from its definition", () => {
  const officerDefinition = defineCartridgeDefinition({
    id: "synthetic-officer-audit",
    audience: "officer",
    contracts: [syntheticOfficerAuditContract] as const,
    access: { synthetic_officer_audit: OFFICER_ACCESS } as const,
    progress: { synthetic_officer_audit: "Auditing." } as const,
  });

  const mismatchedRuntime = defineCartridgeRuntime({
    id: "synthetic-officer-audit",
    audience: "member",
    buildTools: () => [],
  });

  const matchingRuntime = defineCartridgeRuntime({
    id: "synthetic-officer-audit",
    audience: "officer",
    buildTools: () => [],
  });

  assert.throws(
    () => assertCartridgeRuntimesMatch([officerDefinition], [mismatchedRuntime]),
    /audience/u,
  );

  assert.doesNotThrow(() => assertCartridgeRuntimesMatch([officerDefinition], [matchingRuntime]));
});

test("officer cartridge skills with an empty tool list stay hidden from member prompts and member skill reads", async () => {
  const officerSkillDescription = "Officer-only internal audit policy, escalation rules, confidential checks, and review protocol";

  const officerCartridgeWithEmptyToolsSkill = defineCartridgeDefinition({
    id: "synthetic-officer-guide",
    audience: "officer",
    contracts: [syntheticOfficerAuditContract] as const,
    access: { synthetic_officer_audit: OFFICER_ACCESS } as const,
    progress: { synthetic_officer_audit: "Auditing." } as const,
    skills: [
      {
        file: "synthetic-officer-guide.md",
        markdown: [
          "---",
          "name: synthetic-officer-guide",
          `description: ${officerSkillDescription}`,
          "tools: ",
          "---",
          "# Officer-only policy guide",
          "Confidential officer-only instructions.",
        ].join("\n"),
      },
    ] as const,
  });

  const combined: readonly BotCartridgeDefinition[] = [...BOT_CARTRIDGES, officerCartridgeWithEmptyToolsSkill];
  const catalog = skillsWithCartridges(combined);

  assert.equal(skillsFor(false, catalog).some(skill => skill.name === "synthetic-officer-guide"), false);
  assert.equal(skillsFor(true, catalog).some(skill => skill.name === "synthetic-officer-guide"), true);
  assert.equal(skillIndex(false, catalog).includes("synthetic-officer-guide"), false);
  assert.equal(skillIndex(true, catalog).includes("synthetic-officer-guide"), true);

  const memberSystem = agentSystem("{}", "member", combined);
  assert.equal(memberSystem.includes("synthetic-officer-guide"), false);
  assert.equal(memberSystem.includes(officerSkillDescription), false);

  const memberRead = Schema.decodeUnknownSync(Schema.Struct({
    skills: Schema.Array(Schema.Struct({ name: Schema.String })),
    unknown: Schema.Array(Schema.String),
  }))(JSON.parse(await runPure(readSkillTool(false, SKILL_REFERENCES, catalog).run(JSON.stringify({ names: ["synthetic-officer-guide"] })))));

  assert.deepEqual(memberRead.skills, []);
  assert.deepEqual(memberRead.unknown, ["synthetic-officer-guide"]);

  const officerRead = Schema.decodeUnknownSync(Schema.Struct({
    skills: Schema.Array(Schema.Struct({ name: Schema.String })),
    unknown: Schema.Array(Schema.String),
  }))(JSON.parse(await runPure(readSkillTool(true, SKILL_REFERENCES, catalog).run(JSON.stringify({ names: ["synthetic-officer-guide"] })))));

  assert.deepEqual(officerRead.skills.map(skill => skill.name), ["synthetic-officer-guide"]);
  assert.deepEqual(officerRead.unknown, []);
});

test("removing auction-house omits auction report rules and officer report rules stay hidden from members", () => {
  const withoutAuctionHouse = BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "auction-house");
  const memberWithoutAh = agentRules("member", withoutAuctionHouse);
  const officerWithoutAh = agentRules("officer", withoutAuctionHouse);
  const cardRulesWithoutAh = cardRules(withoutAuctionHouse);
  const cardComposerWithoutAh = cardComposerInstructions(withoutAuctionHouse);

  for (const text of [memberWithoutAh, officerWithoutAh, cardRulesWithoutAh, cardComposerWithoutAh]) {
    assert.equal(text.includes("ah_price"), false);
    assert.equal(text.includes("craft_cost"), false);
    assert.equal(text.includes("Use the same history window for price comparisons."), false);
  }

  for (const text of [memberWithoutAh, officerWithoutAh]) {
    assert.equal(text.includes("For Warcraft Logs reports add source beside compose"), true);
  }

  const officerReportCartridge = defineCartridgeDefinition({
    id: "synthetic-officer-report",
    audience: "officer",
    contracts: [syntheticOfficerAuditContract] as const,
    access: { synthetic_officer_audit: OFFICER_ACCESS } as const,
    progress: { synthetic_officer_audit: "Auditing." } as const,
    prompt: {
      report: {
        kindLabel: "officer audit",
        guidance: "Verify audit scope before summarizing.",
        sourceUses: ["synthetic_officer_audit for audits"],
      },
    },
  });

  const combined: readonly BotCartridgeDefinition[] = [...BOT_CARTRIDGES, officerReportCartridge];
  const memberCombined = agentRules("member", combined);
  const officerCombined = agentRules("officer", combined);

  assert.equal(memberCombined.includes("officer audit"), false);
  assert.equal(memberCombined.includes("synthetic_officer_audit"), false);
  assert.equal(officerCombined.includes("officer audit"), true);
  assert.equal(officerCombined.includes("Verify audit scope before summarizing."), true);
  assert.equal(officerCombined.includes("synthetic_officer_audit for audits"), true);
});

test("removing loot-gear omits member loot prompt clauses and officer cartridges cannot declare member-only loot prompt hooks", () => {
  const withoutLoot = BOT_CARTRIDGES.filter(cartridge => cartridge.id !== "loot-gear" && cartridge.id !== "loot-gear-officer");
  const memberWithoutLoot = agentRules("member", withoutLoot);
  const officerWithoutLoot = agentRules("officer", withoutLoot);

  for (const text of [memberWithoutLoot, officerWithoutLoot]) {
    assert.equal(text.includes("member-loot-gear"), false);
    assert.equal(text.includes("loot_standings"), false);
    assert.equal(text.includes("loot_history"), false);
    assert.equal(text.includes("Use the raid-and-roster and member-time-off skills."), true);
  }

  const audience: CartridgeAudience = "officer";

  for (const prompt of [
    { privacyVisibilityRules: ["Officer leak."] },
    { memberRecords: { read: "officer secrets" } },
    { memberRecords: { skill: "officer-secret-skill" } },
    { memberRecords: { note: "Officer note." } },
  ]) {
    const invalid: BotCartridgeDefinition = {
      id: "synthetic-officer-member-prompt",
      audience,
      contracts: [syntheticOfficerAuditContract] as const,
      access: { synthetic_officer_audit: OFFICER_ACCESS } as const,
      progress: { synthetic_officer_audit: "Auditing." } as const,
      prompt,
    };

    assert.throws(() => defineCartridgeDefinition(invalid));
    assert.throws(() => createCartridgeRegistry().with(invalid));
  }
});
