import { quietStack } from "./quiet-stack.ts";
import { publishDueLegacyRosters } from "../src/raid-commands.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import type { D1PreparedStatement } from "@tiger/core/d1-types";
import { mapItemSeason } from "../src/domain/quartermaster.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { lootGearOfficerTools, lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { prepareLootCommand } from "../src/loot-commands.ts";
import { plannerTools } from "../src/planner-tools.ts";
import { prepareRaidCommandComponent } from "../src/raid-commands.ts";
import { readStrategyRoster } from "../src/strategy-roster.ts";
import { raidOfficerTools } from "../src/agent-parity-raids.ts";
import { guildFactsTool } from "../src/agent-guild-facts.ts";
import { run as runEffect, run as runTestEffect, runPrepared, runPure } from "./run-effect.ts";
import { NO_CHARACTER } from "@tiger/core/game-name";
import { characterTools } from "../src/agent-parity-characters.ts";
import { SET_MY_SETTINGS_INVALID_MESSAGE } from "../src/capabilities/characters.ts";
import { RUN_TOKEN_SECRET, Stack } from "./agent-live/stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runOptional, effectTools } from "./bound-tools.ts";
import { unreadDiscord } from "./unread-discord.ts";

const MEMBER = fixtureId("member.m08");

const OTHER = fixtureId("member.m07");

const GM = fixtureId("member.m01");

const RAID_LEAD = fixtureId("member.m02");

const TANK_LEAD = fixtureId("member.m03");

const OFFICIAL_RAIDS = "300000000000000555";

const BEFORE = "2026-11-09T18:00:00.000Z";

const DURING = "2026-12-14T03:00:00.000Z";

const AFTER = "2026-12-14T05:00:00.000Z";

const AFTER_DEADLINE = "2026-12-14T11:00:00.000Z";

type ToolArguments = Readonly<Record<string, string | number | boolean | readonly string[] | readonly { readonly item_id: number; readonly quantity: number }[] | readonly { readonly character: string; readonly seat?: string }[] | readonly { readonly memberId: string; readonly group: number | string | null }[] | { readonly name: string; readonly items?: readonly string[]; readonly allNeedingSeason?: boolean } | { readonly proposal: string; readonly change: string; readonly character: string; readonly role?: string }>>;

const replyFields = {
  outcome: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  card: Schema.optional(Schema.String),
  revision: Schema.optional(Schema.Finite),
  changed: Schema.optional(Schema.Finite),
  notFound: Schema.optional(Schema.Finite),
};

const reply = looseStruct(replyFields);

interface Options {
  readonly callId?: string;
  readonly now?: string;
  readonly createdAt?: string;
  readonly beforeBatch?: () => void | Promise<void>;
}

interface Opened {
  readonly stack: Stack;
  readonly call: (family: string, tool: string, args: ToolArguments, options?: Options) => Promise<{ readonly status: number; readonly text: string }>;
  readonly json: (family: string, tool: string, args: ToolArguments, options?: Options) => Promise<typeof reply.Type>;
}

function open(author: string, shared?: Stack): Opened {
  const stack = shared ?? quietStack();
  const channel = stack.sim.openDm(author);
  const id = stack.sim.say(channel, author, "hello");
  const ready = stack.hook(id, channel, author, "hello", null, true).then(() => stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run("2099-01-01T00:00:00.000Z", id));
  const claims = { v: 1, requester: author, guild: GUILD_ID, channel, dm: true, run: id } as const;

  const call: Opened["call"] = async (family, tool, args, options = {}) => {
    await ready;
    const at = options.now ?? BEFORE;
    stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(options.createdAt ?? at, id);
    const token = await signRunToken(RUN_TOKEN_SECRET, { ...claims, exp: Math.floor(Date.parse(at) / 1_000) + RUN_TOKEN_SECONDS });
    const baseDb = stack.env.DB;
    let injected = false;

    const db = options.beforeBatch === undefined ? baseDb : {
      prepare: (query: string) => baseDb.prepare(query),
      batch: async (statements: readonly D1PreparedStatement[]) => {
        if (!injected) {
          injected = true;
          await options.beforeBatch?.();
        }

        return baseDb.batch?.(statements) ?? [];
      },
    };

    const env = options.beforeBatch === undefined ? stack.env : { ...stack.env, DB: db };
    const response = await runPrepared(env, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ callId: options.callId ?? crypto.randomUUID(), arguments: JSON.stringify(args) }) }), env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), at));
    const body: { text?: string; error?: string } = await response.json();

    return { status: response.status, text: body.text ?? body.error ?? "" };
  };

  return { stack, call, json: async (family, tool, args, options) => Schema.decodeUnknownSync(reply)(JSON.parse((await call(family, tool, args, options)).text)) };
}

const characterRows = (run: Opened, member: string) => run.stack.database.prepare("SELECT id, first_name, last_name, class, spec, role, is_main, archived_at FROM characters WHERE member_id = ? ORDER BY id").all(member);

const logLines = (run: Opened, like: string) => run.stack.database.prepare("SELECT line FROM bot_log_events WHERE key LIKE ?").all(like).map(row => String(row["line"]));

const jobCount = (run: Opened, like: string) => Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE ?").get(like)?.["n"]);

const tokens = Schema.Array(looseStruct({ id: Schema.Finite, name: Schema.optional(Schema.String), first_name: Schema.optional(Schema.String), readToken: Schema.String }));

async function readCharacter(run: Opened, first: string): Promise<{ readonly characterId: number; readonly readToken: string }> {
  const rows = Schema.decodeUnknownSync(tokens)(JSON.parse((await run.call("read", "my_characters", {})).text));
  const row = rows.find(item => item.first_name === first);

  assert.ok(row, `my_characters lists ${first}`);

  return { characterId: row.id, readToken: row.readToken };
}

test("the parity tools are in the registry with the right family and officer flag", () => {
  const members = ["my_legendary", "manage_my_characters", "set_my_settings", "mark_boss_ready", "post_raid_roster"] as const;
  const officers = ["record_attendance", "draft_raid", "assign_boss_duty", "set_class_seats", "set_raid_groups", "record_loot_award", "review_loot_items", "manage_legendary_chain", "start_loot_season", "set_member_rank", "set_member_crew", "open_trial_review", "manage_loot_addon", "manage_loot_incident", "mark_bench"] as const;

  for (const name of members) assert.partialDeepStrictEqual(AGENT_TOOLS[name], { access: "write", who: "member", where: "anywhere", private: true }, name);
  assert.partialDeepStrictEqual(AGENT_TOOLS.cancel_run, { access: "write", who: "member", where: "anywhere", private: true, confirmation: true });

  for (const name of officers) assert.deepEqual([AGENT_TOOLS[name].access, AGENT_TOOLS[name].private], ["write", true], name);
  assert.deepEqual(AGENT_TOOLS.legendary_chains, { access: "read", who: "member", where: "anywhere", private: true });
  assert.partialDeepStrictEqual(AGENT_TOOLS.raid_plan, { access: "read", who: "member", where: "anywhere", private: true });
  assert.deepEqual(AGENT_TOOLS.raid_check, { access: "read", who: "officer", where: "officers", private: true });
  assert.deepEqual(AGENT_TOOLS.raid_attendance, { access: "read", who: "raid_lead", where: "officers", private: true });
  assert.deepEqual(AGENT_TOOLS.loot_incidents, { access: "read", who: "officer", where: "officers", private: true });
  assert.deepEqual(AGENT_TOOLS.list_loot_items, { access: "read", who: "officer", where: "officers", private: true });
  assert.deepEqual(AGENT_TOOLS.prized_loot_list, { access: "read", who: "member", where: "anywhere", private: true });
  assert.deepEqual(AGENT_TOOLS.loot_guide, { access: "read", who: "member", where: "anywhere", private: false });
  assert.deepEqual(AGENT_TOOLS.my_loot_incidents, { access: "read", who: "member", where: "anywhere", private: true });
});

test("a member adds a character; a retry adds nothing and no line is logged; bad input changes nothing", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());

  const added = await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "subtlety" }, { callId: "add-1" });
  assert.equal(added.outcome, "added");
  assert.equal(characterRows(run, MEMBER).filter(row => row["first_name"] === "Nix").length, 1);
  assert.deepEqual(logLines(run, "character:%"), []);

  const again = await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "subtlety" }, { callId: "add-1" });
  assert.equal(again.outcome, "unchanged");
  assert.equal(characterRows(run, MEMBER).filter(row => row["first_name"] === "Nix").length, 1);

  for (const bad of [{ name: "Nix", class: "rogue", spec: "subtlety" }, { name: "Nix Daemon", class: "monk", spec: "subtlety" }, { name: "Mira Vale", class: "priest", spec: "assassination" }, { name: "Mira Vale", class: "druid", spec: "feral" }]) {
    const refused = await run.json("write", "manage_my_characters", { action: "add", ...bad });
    assert.ok(refused.error, JSON.stringify(bad));
  }

  assert.equal(characterRows(run, MEMBER).length, 2, "the member has the main and Nix Daemon only");
  assert.equal((await run.call("write", "manage_my_characters", { action: "add", name: "Mira Vale", class: "priest", spec: "holy", extra: 1 })).text.includes("Nothing was changed"), true);
});

test("changing a character that exists needs a read of the same run, and a stale or foreign receipt changes nothing", async t => {
  const run = open(MEMBER);
  const other = open(OTHER, run.stack);
  t.after(() => run.stack.close());
  await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "subtlety" });

  const unread = await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "assassination" });
  assert.match(unread.error ?? "", /my_characters/u);

  const nix = await readCharacter(run, "Nix");
  run.stack.database.prepare("UPDATE characters SET spec = 'combat' WHERE id = ?").run(nix.characterId);
  const stale = await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "assassination", ...nix });
  assert.match(stale.error ?? "", /changed after your read/u);

  const fresh = await readCharacter(run, "Nix");
  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "assassination", ...fresh })).error ?? "", /set_my_character_spec/u);
  assert.equal((await run.json("write", "set_my_character_spec", { spec: "assassination", ...fresh })).outcome, "updated");
  assert.equal(String(run.stack.database.prepare("SELECT spec FROM characters WHERE id = ?").get(nix.characterId)?.["spec"]), "assassination");

  const foreign = await other.json("write", "manage_my_characters", { action: "remove", ...fresh });
  assert.ok(foreign.error);
  const mine = await readCharacter(other, "Garrick");
  const crossed = await other.json("write", "manage_my_characters", { action: "remove", characterId: fresh.characterId, readToken: mine.readToken });
  assert.ok(crossed.error);
  assert.equal(characterRows(run, MEMBER).some(row => row["id"] === fresh.characterId && row["archived_at"] === null), true, "the character of the first member is still there");
});

test("a member sets the main and removes a character; a coming signup blocks the removal; repeats are harmless", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "subtlety" });
  const nix = await readCharacter(run, "Nix");

  assert.equal((await run.json("write", "manage_my_characters", { action: "main", ...nix }, { callId: "main-1" })).outcome, "main_set");
  assert.equal(Number(run.stack.database.prepare("SELECT is_main FROM characters WHERE id = ?").get(nix.characterId)?.["is_main"]), 1);
  assert.match((await run.json("write", "manage_my_characters", { action: "main", ...nix })).error ?? "", /changed after your read/u);
  const currentMain = await readCharacter(run, "Nix");
  assert.equal((await run.json("write", "manage_my_characters", { action: "main", ...currentMain })).outcome, "unchanged");

  const old = await readCharacter(run, "Hesper");
  run.stack.database.prepare("DELETE FROM signups WHERE member_id = ?").run(MEMBER);
  run.stack.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'in', ?)").run(MEMBER, old.characterId, BEFORE);
  const blocked = await run.json("write", "manage_my_characters", { action: "remove", ...old });
  assert.match(blocked.error ?? "", /signed up/u);
  assert.equal(characterRows(run, MEMBER).filter(row => row["archived_at"] === null).length, 2);

  run.stack.database.prepare("DELETE FROM signups WHERE member_id = ?").run(MEMBER);
  assert.equal((await run.json("write", "manage_my_characters", { action: "remove", ...old }, { callId: "rm-1" })).outcome, "removed");
  assert.equal((await run.json("write", "manage_my_characters", { action: "remove", ...old }, { callId: "rm-1" })).error !== undefined, true, "the character is gone, so a repeat changes nothing");
  assert.match((await run.json("write", "manage_my_characters", { action: "main", ...old })).error ?? "", /active characters/u);
  assert.equal(characterRows(run, MEMBER).filter(row => row["archived_at"] === null).length, 1);
});

test("restoring an archived character needs no read receipt", async t => {
  const run = open(MEMBER);

  t.after(() => run.stack.close());
  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "subtlety" })).outcome, "added");
  const initial = await readCharacter(run, "Nix");

  assert.equal((await run.json("write", "manage_my_characters", { action: "remove", ...initial })).outcome, "removed");

  const restoredSame = await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "rogue", spec: "subtlety" });

  assert.equal(restoredSame.outcome, "updated");
  assert.equal(restoredSame.message, "Character updated.");
  const nixRows = characterRows(run, MEMBER).filter(row => row["first_name"] === "Nix");

  assert.equal(nixRows.length, 1);
  assert.deepEqual(
    { id: nixRows[0]?.["id"], class: nixRows[0]?.["class"], spec: nixRows[0]?.["spec"], role: nixRows[0]?.["role"], archived: nixRows[0]?.["archived_at"] },
    { id: initial.characterId, class: "rogue", spec: "subtlety", role: "melee", archived: null },
  );

  const restoredRead = await readCharacter(run, "Nix");

  assert.equal((await run.json("write", "manage_my_characters", { action: "remove", ...restoredRead })).outcome, "removed");

  const restoredChanged = await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "mage", spec: "frost" });

  assert.equal(restoredChanged.outcome, "updated");
  assert.deepEqual({ ...run.stack.database.prepare("SELECT class, spec, archived_at FROM characters WHERE id = ?").get(initial.characterId) }, { class: "mage", spec: "frost", archived_at: null });
});

test("character receipts hash class and role verbatim, reject mismatched ids, and save class and role updates", async t => {
  const run = open(MEMBER);

  t.after(() => run.stack.close());
  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "tank" })).outcome, "added");

  const sameCase = await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "DRUID", spec: "FERAL", role: "tank" });

  assert.equal(sameCase.outcome, "unchanged");

  const hesper = await readCharacter(run, "Hesper");
  const fern = await readCharacter(run, "Fern");
  const wrongId = await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "melee", ...hesper });

  assert.match(wrongId.error ?? "", /not the character with that name/u);

  run.stack.database.prepare("UPDATE characters SET role = 'melee' WHERE id = ?").run(fern.characterId);
  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "druid", spec: "balance", ...fern })).error ?? "", /changed after your read/u);
  assert.match((await run.json("write", "manage_my_characters", { action: "main", ...fern })).error ?? "", /changed after your read/u);
  assert.match((await run.json("write", "manage_my_characters", { action: "remove", ...fern })).error ?? "", /changed after your read/u);

  const meleeFern = await readCharacter(run, "Fern");

  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "tank", ...meleeFern })).error ?? "", /set_my_character_spec/u);
  assert.equal((await run.json("write", "set_my_character_spec", { spec: "feral", role: "tank", ...meleeFern })).outcome, "updated");
  assert.equal(run.stack.database.prepare("SELECT role FROM characters WHERE id = ?").get(fern.characterId)?.["role"], "tank");

  run.stack.database.prepare("UPDATE characters SET class = 'mage', spec = 'fire', role = 'dps' WHERE id = ?").run(fern.characterId);
  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "mage", spec: "fire" })).error ?? "", /my_characters/u);

  const legacyFern = await readCharacter(run, "Fern");

  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "mage", spec: "fire", ...legacyFern })).error ?? "", /set_my_character_spec/u);
  assert.equal((await run.json("write", "set_my_character_spec", { spec: "fire", ...legacyFern })).outcome, "updated");
  assert.equal(run.stack.database.prepare("SELECT role FROM characters WHERE id = ?").get(fern.characterId)?.["role"], "ranged");

  const mageFern = await readCharacter(run, "Fern");

  run.stack.database.prepare("UPDATE characters SET class = 'warlock' WHERE id = ?").run(fern.characterId);
  assert.match((await run.json("write", "manage_my_characters", { action: "main", ...mageFern })).error ?? "", /changed after your read/u);

  const warlockFern = await readCharacter(run, "Fern");

  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "priest", spec: "holy", ...warlockFern })).outcome, "updated");
  assert.deepEqual({ ...run.stack.database.prepare("SELECT class, spec FROM characters WHERE id = ?").get(fern.characterId) }, { class: "priest", spec: "holy" });
});

const overrideCount = (run: Opened, member: string) => Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM member_discord_role_overrides WHERE member_id = ?").get(member)?.["n"]);

const seedOverrides = (run: Opened, member: string) => {
  run.stack.database.prepare("DELETE FROM member_discord_role_overrides WHERE member_id = ?").run(member);
  run.stack.database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES (?, 'r-1', 'give', ?, ?), (?, 'r-2', 'remove', ?, ?)").run(member, OTHER, BEFORE, member, OTHER, BEFORE);
};

const characterState = (run: Opened, id: number) => {
  const row = run.stack.database.prepare("SELECT id, member_id, first_name, last_name, class, spec, role, is_main, archived_at, qm_change_seq FROM characters WHERE id = ?").get(id);

  return row === undefined ? null : { ...row };
};

test("spelling variants of active characters require their current signed read, while archive restore and new additions need none", async t => {
  const run = open(MEMBER);

  t.after(() => run.stack.close());
  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "Bramwell Möss", class: "rogue", spec: "combat" })).outcome, "added");
  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "Alder Stone", class: "priest", spec: "discipline" })).outcome, "added");
  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, '𝔑𝔦𝔵', '𝔇𝔞𝔢𝔪𝔬𝔫', 'warlock', 'destruction', 'ranged', 0)").run(MEMBER);
  const bramwell = await readCharacter(run, "Bramwell");
  const alder = await readCharacter(run, "Alder");
  const nix = await readCharacter(run, "𝔑𝔦𝔵");
  seedOverrides(run, MEMBER);

  for (const variant of ["bramwell moss", "BRAMWELL MÖSS", "bramwell mo\u0308ss", "Ｂｒａｍｗｅｌｌ Ｍｏｓｓ"]) {
    const refused = await run.json("write", "manage_my_characters", { action: "add", name: variant, class: "mage", spec: "fire" });

    assert.match(refused.error ?? "", /my_characters/u, variant);
  }

  for (const variant of ["𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢", "ALDER stone"]) {
    const refused = await run.json("write", "manage_my_characters", { action: "add", name: variant, class: "mage", spec: "fire" });

    assert.match(refused.error ?? "", /my_characters/u, variant);
  }

  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "mage", spec: "fire" })).error ?? "", /my_characters/u, "plain input matching legacy fancy-letter row");
  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "BRAMWELL MOSS", class: "rogue", spec: "combat" })).outcome, "unchanged");
  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "bramwell moss", class: "rogue", spec: "subtlety", ...alder })).error ?? "", /not the character with that name/u);
  assert.equal(characterRows(run, MEMBER).length, 4);
  assert.equal(characterState(run, bramwell.characterId)?.["spec"], "combat");
  assert.equal(characterState(run, alder.characterId)?.["spec"], "discipline");
  assert.equal(characterState(run, nix.characterId)?.["spec"], "destruction");
  assert.equal(overrideCount(run, MEMBER), 2);

  const redirect = await run.json("write", "manage_my_characters", { action: "add", name: "bramwell mo\u0308ss", class: "rogue", spec: "subtlety", ...bramwell });

  assert.match(redirect.error ?? "", /set_my_character_spec/u);
  assert.equal((await run.json("write", "set_my_character_spec", { spec: "subtlety", ...bramwell })).outcome, "updated");
  assert.equal(characterState(run, bramwell.characterId)?.["first_name"], "Bramwell");
  assert.equal(characterState(run, bramwell.characterId)?.["last_name"], "Möss");
  assert.equal(characterState(run, bramwell.characterId)?.["spec"], "subtlety");
  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "Nix Daemon", class: "warlock", spec: "affliction", ...nix })).error ?? "", /set_my_character_spec/u);
  assert.equal((await run.json("write", "set_my_character_spec", { spec: "affliction", ...nix })).outcome, "updated");
  assert.equal(characterState(run, nix.characterId)?.["spec"], "affliction");

  const bramwellFresh = await readCharacter(run, "Bramwell");

  assert.equal((await run.json("write", "manage_my_characters", { action: "remove", ...bramwellFresh })).outcome, "removed");

  const restored = await run.json("write", "manage_my_characters", { action: "add", name: "bramwell moss", class: "rogue", spec: "assassination" });

  assert.equal(restored.outcome, "updated");
  assert.equal(characterState(run, bramwell.characterId)?.["archived_at"], null);
  assert.equal(characterState(run, bramwell.characterId)?.["spec"], "assassination");
  assert.equal(characterState(run, bramwell.characterId)?.["last_name"], "Möss");
  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "Mira Vale", class: "mage", spec: "frost" })).outcome, "added");
  assert.equal(characterRows(run, MEMBER).length, 5);

  run.stack.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (900, ?, 'tamsin', 'reed', 'mage', 'fire', 'ranged', 0, '2026-10-01T00:00:00.000Z')").run(MEMBER);
  run.stack.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (901, ?, 'Tamsin', 'Reéd', 'rogue', 'combat', 'melee', 0, NULL)").run(MEMBER);
  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "tamsin reed", class: "rogue", spec: "subtlety" })).error ?? "", /my_characters/u);
  const tamsin = await readCharacter(run, "Tamsin");

  assert.equal(tamsin.characterId, 901);
  assert.match((await run.json("write", "manage_my_characters", { action: "add", name: "tamsin reed", class: "rogue", spec: "subtlety", ...tamsin })).error ?? "", /set_my_character_spec/u);
  assert.equal((await run.json("write", "set_my_character_spec", { spec: "subtlety", ...tamsin })).outcome, "updated");
  assert.equal(characterState(run, 900)?.["archived_at"], "2026-10-01T00:00:00.000Z");
  assert.equal(characterState(run, 901)?.["spec"], "subtlety");
});

test("promoting an alt invalidates its earlier edit and removal receipts", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const formerMain = await readCharacter(run, "Hesper");
  const add = { action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "tank" };
  assert.equal((await run.json("write", "manage_my_characters", add)).outcome, "added");
  const fern = await readCharacter(run, "Fern");
  assert.equal((await run.json("write", "manage_my_characters", { action: "main", ...fern })).outcome, "main_set");
  const before = characterState(run, fern.characterId);

  for (const change of [{ ...add, spec: "balance", role: "ranged" }, { action: "remove" }]) {
    const result = await run.json("write", "manage_my_characters", { ...change, ...fern });

    assert.match(result.error ?? "", /changed after your read/u);
    assert.deepEqual(characterState(run, fern.characterId), before);
  }

  const demoted = await run.json("write", "manage_my_characters", { action: "main", ...formerMain });
  assert.match(demoted.error ?? "", /changed after your read/u);
  assert.deepEqual(characterState(run, fern.characterId), before);

  const fresh = await readCharacter(run, "Fern");
  assert.match((await run.json("write", "manage_my_characters", { ...add, spec: "balance", role: "ranged", ...fresh })).error ?? "", /set_my_character_spec/u);
  assert.equal((await run.json("write", "set_my_character_spec", { spec: "balance", ...fresh })).outcome, "updated");
});

test("a competing promotion keeps the winning main and overrides intact", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const db = run.stack.database;
  const add = db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Moss', 'druid', 'feral', 'tank', 0)");
  add.run(MEMBER, "Beta");
  add.run(MEMBER, "Gamma");
  const beta = await readCharacter(run, "Beta");
  const gamma = await readCharacter(run, "Gamma");

  const result = await run.json("write", "manage_my_characters", { action: "main", ...beta }, {
    beforeBatch: async () => {
      const winner = await run.json("write", "manage_my_characters", { action: "main", ...gamma });
      assert.equal(winner.outcome, "main_set");
      seedOverrides(run, MEMBER);
    },
  });

  assert.match(result.error ?? "", /changed after your read/u);
  assert.equal(characterState(run, gamma.characterId)?.["is_main"], 1);
  assert.equal(characterState(run, beta.characterId)?.["is_main"], 0);
  assert.equal(overrideCount(run, MEMBER), 2);
});

test("a first main selection cannot replace a main chosen during the request", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const db = run.stack.database;
  db.prepare("UPDATE characters SET is_main = 0 WHERE member_id = ?").run(MEMBER);
  const other = db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Gamma', 'Moss', 'druid', 'feral', 'tank', 0)").run(MEMBER);
  const hesper = await readCharacter(run, "Hesper");

  const result = await run.json("write", "manage_my_characters", { action: "main", ...hesper }, {
    beforeBatch: () => {
      db.prepare("UPDATE characters SET is_main = 1 WHERE id = ?").run(other.lastInsertRowid);
    },
  });

  assert.match(result.error ?? "", /changed after your read/u);
  assert.equal(characterState(run, Number(other.lastInsertRowid))?.["is_main"], 1);
  assert.equal(characterState(run, hesper.characterId)?.["is_main"], 0);
  db.prepare("UPDATE characters SET is_main = 0 WHERE member_id = ?").run(MEMBER);
  assert.equal((await run.json("write", "manage_my_characters", { action: "main", ...hesper })).outcome, "main_set");
});

test("competing changes between final read and SQL are refused atomically for add, main, and remove without partial effects", async t => {
  const run = open(MEMBER);

  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const hesper = await readCharacter(run, "Hesper");

  assert.equal((await run.json("write", "manage_my_characters", { action: "add", name: "Fern Moss", class: "druid", spec: "feral", role: "tank" })).outcome, "added");
  const fernId = (await readCharacter(run, "Fern")).characterId;

  const historyCount = () => Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_character_history").get()?.["n"]);

  const expectRaceRefused = async (
    label: string,
    args: ToolArguments,
    mutate: () => void,
    expectedError: RegExp,
  ) => {
    seedOverrides(run, MEMBER);
    let fired = false;
    let historyAfterMutate = 0;

    const response = await run.json("write", "manage_my_characters", args, { beforeBatch: () => {
      fired = true;
      mutate();
      historyAfterMutate = historyCount();
    } });

    assert.equal(fired, true, `${label}: batch hook ran`);
    assert.match(response.error ?? "", expectedError, `${label}: refused with expected reason`);
    assert.equal(overrideCount(run, MEMBER), 2, `${label}: overrides kept`);
    assert.equal(historyCount(), historyAfterMutate, `${label}: no character history trigger row`);
  };

  const fernAction = async (action: "add" | "main" | "remove") => {
    const fern = await readCharacter(run, "Fern");

    return action === "add" ? { action, name: "Fern Moss", class: "mage", spec: "fire", ...fern } : { action, ...fern };
  };

  await expectRaceRefused(
    "add spec race",
    await fernAction("add"),
    () => { run.stack.database.prepare("UPDATE characters SET spec = 'restoration', role = 'healer' WHERE id = ?").run(fernId); },
    /changed after your read/u,
  );
  assert.equal(characterState(run, fernId)?.["spec"], "restoration");

  run.stack.database.prepare("UPDATE characters SET class = 'Warrior', spec = 'Fury', role = 'dps' WHERE id = ?").run(fernId);
  await expectRaceRefused(
    "add verbatim class case race",
    await fernAction("add"),
    () => { run.stack.database.prepare("UPDATE characters SET class = 'warrior' WHERE id = ?").run(fernId); },
    /changed after your read/u,
  );
  assert.equal(characterState(run, fernId)?.["class"], "warrior");
  assert.equal(characterState(run, fernId)?.["spec"], "Fury");

  await expectRaceRefused(
    "add legacy role race",
    await fernAction("add"),
    () => { run.stack.database.prepare("UPDATE characters SET role = 'melee' WHERE id = ?").run(fernId); },
    /changed after your read/u,
  );
  assert.equal(characterState(run, fernId)?.["role"], "melee");

  await expectRaceRefused(
    "add rename race",
    await fernAction("add"),
    () => { run.stack.database.prepare("UPDATE characters SET first_name = 'Ferne' WHERE id = ?").run(fernId); },
    /changed after your read/u,
  );
  assert.equal(characterState(run, fernId)?.["first_name"], "Ferne");
  run.stack.database.prepare("UPDATE characters SET first_name = 'Fern' WHERE id = ?").run(fernId);

  await expectRaceRefused(
    "add is_main race",
    await fernAction("add"),
    () => {
      run.stack.database.prepare("UPDATE characters SET is_main = 0 WHERE id = ?").run(hesper.characterId);
      run.stack.database.prepare("UPDATE characters SET is_main = 1 WHERE id = ?").run(fernId);
    },
    /changed after your read/u,
  );
  assert.equal(characterState(run, fernId)?.["spec"], "Fury");
  run.stack.database.prepare("UPDATE characters SET is_main = 0 WHERE id = ?").run(fernId);
  run.stack.database.prepare("UPDATE characters SET is_main = 1 WHERE id = ?").run(hesper.characterId);

  await expectRaceRefused(
    "add archive and replace race",
    await fernAction("add"),
    () => {
      run.stack.database.prepare("UPDATE characters SET first_name = 'Fernold', archived_at = ? WHERE id = ?").run(BEFORE, fernId);
      run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Fern', 'Moss', 'warrior', 'Fury', 'melee', 0)").run(MEMBER);
    },
    /active characters/u,
  );
  const replacementFern = Number(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND first_name = 'Fern' AND archived_at IS NULL").get(MEMBER)?.["id"]);

  assert.equal(characterState(run, fernId)?.["archived_at"], BEFORE);
  assert.equal(characterState(run, replacementFern)?.["spec"], "Fury");
  run.stack.database.prepare("DELETE FROM characters WHERE id = ?").run(replacementFern);
  run.stack.database.prepare("UPDATE characters SET first_name = 'Fern', archived_at = NULL WHERE id = ?").run(fernId);

  await expectRaceRefused(
    "add ownership race",
    await fernAction("add"),
    () => { run.stack.database.prepare("UPDATE characters SET member_id = ? WHERE id = ?").run(OTHER, fernId); },
    /active characters/u,
  );
  assert.equal(characterState(run, fernId)?.["member_id"], OTHER);
  assert.equal(characterState(run, fernId)?.["spec"], "Fury");
  run.stack.database.prepare("UPDATE characters SET member_id = ? WHERE id = ?").run(MEMBER, fernId);

  await expectRaceRefused(
    "add departed member race",
    await fernAction("add"),
    () => { run.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(BEFORE, MEMBER); },
    /Only active members/u,
  );
  assert.equal(characterState(run, fernId)?.["spec"], "Fury");
  run.stack.database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(MEMBER);

  run.stack.database.prepare("UPDATE characters SET class = 'Warrior' WHERE id = ?").run(fernId);
  const hesperBeforeCase = characterState(run, hesper.characterId);
  await expectRaceRefused(
    "main verbatim class case race",
    await fernAction("main"),
    () => { run.stack.database.prepare("UPDATE characters SET class = 'warrior' WHERE id = ?").run(fernId); },
    /changed after your read/u,
  );
  assert.deepEqual(characterState(run, hesper.characterId), hesperBeforeCase);
  assert.equal(characterState(run, fernId)?.["is_main"], 0);

  const hesperBeforeReplace = characterState(run, hesper.characterId);
  await expectRaceRefused(
    "main archive and replace race",
    await fernAction("main"),
    () => {
      run.stack.database.prepare("UPDATE characters SET first_name = 'Fernold', archived_at = ? WHERE id = ?").run(BEFORE, fernId);
      run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Fern', 'Moss', 'warrior', 'Fury', 'melee', 0)").run(MEMBER);
    },
    /active characters/u,
  );
  const replacementMainFern = Number(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND first_name = 'Fern' AND archived_at IS NULL").get(MEMBER)?.["id"]);

  assert.deepEqual(characterState(run, hesper.characterId), hesperBeforeReplace);
  assert.equal(characterState(run, replacementMainFern)?.["is_main"], 0);
  run.stack.database.prepare("DELETE FROM characters WHERE id = ?").run(replacementMainFern);
  run.stack.database.prepare("UPDATE characters SET first_name = 'Fern', archived_at = NULL WHERE id = ?").run(fernId);

  const hesperBefore = characterState(run, hesper.characterId);
  await expectRaceRefused(
    "main spec race does not demote existing main",
    await fernAction("main"),
    () => { run.stack.database.prepare("UPDATE characters SET spec = 'protection', role = 'tank' WHERE id = ?").run(fernId); },
    /changed after your read/u,
  );
  assert.deepEqual(characterState(run, hesper.characterId), hesperBefore, "existing main untouched");
  assert.equal(characterState(run, fernId)?.["is_main"], 0);
  assert.equal(characterState(run, fernId)?.["spec"], "protection");

  await expectRaceRefused(
    "main is_main race",
    await fernAction("main"),
    () => {
      run.stack.database.prepare("UPDATE characters SET is_main = 0 WHERE id = ?").run(hesper.characterId);
      run.stack.database.prepare("UPDATE characters SET is_main = 1 WHERE id = ?").run(fernId);
    },
    /changed after your read/u,
  );
  run.stack.database.prepare("UPDATE characters SET is_main = 0 WHERE id = ?").run(fernId);
  run.stack.database.prepare("UPDATE characters SET is_main = 1 WHERE id = ?").run(hesper.characterId);

  const hesperBeforeTransfer = characterState(run, hesper.characterId);
  await expectRaceRefused(
    "main ownership race",
    await fernAction("main"),
    () => { run.stack.database.prepare("UPDATE characters SET member_id = ? WHERE id = ?").run(OTHER, fernId); },
    /active characters/u,
  );
  assert.deepEqual(characterState(run, hesper.characterId), hesperBeforeTransfer);
  assert.equal(characterState(run, fernId)?.["member_id"], OTHER);
  assert.equal(characterState(run, fernId)?.["is_main"], 0);
  run.stack.database.prepare("UPDATE characters SET member_id = ? WHERE id = ?").run(MEMBER, fernId);

  run.stack.database.prepare("INSERT OR REPLACE INTO addon_seen_characters (member_id, name_key, name, class) VALUES (?, 'fern moss', 'Fern Moss', 'warrior')").run(MEMBER);
  const seenCount = () => Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM addon_seen_characters WHERE member_id = ? AND name_key = 'fern moss'").get(MEMBER)?.["n"]);

  await expectRaceRefused(
    "remove spec race reports stale and keeps addon_seen_characters",
    await fernAction("remove"),
    () => { run.stack.database.prepare("UPDATE characters SET spec = 'arms' WHERE id = ?").run(fernId); },
    /changed after your read/u,
  );
  assert.equal(characterState(run, fernId)?.["archived_at"], null);
  assert.equal(seenCount(), 1);

  await expectRaceRefused(
    "remove already-archived at same timestamp keeps addon_seen_characters",
    await fernAction("remove"),
    () => { run.stack.database.prepare("UPDATE characters SET archived_at = ? WHERE id = ?").run(BEFORE, fernId); },
    /active characters/u,
  );
  assert.equal(seenCount(), 1);
  run.stack.database.prepare("UPDATE characters SET archived_at = NULL WHERE id = ?").run(fernId);

  await expectRaceRefused(
    "remove is_main race keeps row active and side effects",
    await fernAction("remove"),
    () => {
      run.stack.database.prepare("UPDATE characters SET is_main = 0 WHERE id = ?").run(hesper.characterId);
      run.stack.database.prepare("UPDATE characters SET is_main = 1 WHERE id = ?").run(fernId);
    },
    /changed after your read/u,
  );
  assert.equal(characterState(run, fernId)?.["archived_at"], null);
  assert.equal(seenCount(), 1);
  run.stack.database.prepare("UPDATE characters SET is_main = 0 WHERE id = ?").run(fernId);
  run.stack.database.prepare("UPDATE characters SET is_main = 1 WHERE id = ?").run(hesper.characterId);

  await expectRaceRefused(
    "remove ownership race keeps row active and side effects",
    await fernAction("remove"),
    () => { run.stack.database.prepare("UPDATE characters SET member_id = ? WHERE id = ?").run(OTHER, fernId); },
    /active characters/u,
  );
  assert.equal(characterState(run, fernId)?.["member_id"], OTHER);
  assert.equal(characterState(run, fernId)?.["archived_at"], null);
  assert.equal(seenCount(), 1);
  run.stack.database.prepare("UPDATE characters SET member_id = ? WHERE id = ?").run(MEMBER, fernId);

  await expectRaceRefused(
    "remove future signup race reports future_signup and keeps side effects",
    await fernAction("remove"),
    () => {
      run.stack.database.prepare("DELETE FROM signups WHERE member_id = ?").run(MEMBER);
      run.stack.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'in', ?)").run(MEMBER, fernId, BEFORE);
    },
    /signed up/u,
  );
  assert.equal(characterState(run, fernId)?.["archived_at"], null);
  assert.equal(seenCount(), 1);
  run.stack.database.prepare("DELETE FROM signups WHERE member_id = ?").run(MEMBER);

  await expectRaceRefused(
    "add no-active spelling-variant insert race",
    { action: "add", name: "Bramwell Möss", class: "rogue", spec: "combat" },
    () => { run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'BRAMWELL', 'MOSS', 'mage', 'fire', 'ranged', 0)").run(MEMBER); },
    /changed after your read/u,
  );
  const bramwellRows = characterRows(run, MEMBER).filter(row => String(row["first_name"]).toLowerCase() === "bramwell");

  assert.equal(bramwellRows.length, 1);
  assert.equal(bramwellRows[0]?.["class"], "mage");

  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'Bram', 'Ash', 'rogue', 'combat', 'melee', 0, '2026-10-01T00:00:00.000Z')").run(MEMBER);
  const bramId = Number(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND first_name = 'Bram'").get(MEMBER)?.["id"]);

  await expectRaceRefused(
    "add no-active archive restore race",
    { action: "add", name: "Bram Ash", class: "priest", spec: "holy" },
    () => { run.stack.database.prepare("UPDATE characters SET archived_at = NULL, class = 'hunter', spec = 'survival' WHERE id = ?").run(bramId); },
    /changed after your read/u,
  );
  assert.equal(characterState(run, bramId)?.["class"], "hunter");

  run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'Rowan', 'Birk', 'rogue', 'combat', 'melee', 0, '2026-10-01T00:00:00.000Z')").run(MEMBER);
  const rowanId = Number(run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? AND first_name = 'Rowan'").get(MEMBER)?.["id"]);

  await expectRaceRefused(
    "add no-active archived row refuses when a spelling-variant active row is inserted",
    { action: "add", name: "Rowan Birk", class: "priest", spec: "holy" },
    () => { run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'rowan', 'bírk', 'warlock', 'affliction', 'ranged', 0)").run(MEMBER); },
    /changed after your read/u,
  );
  assert.equal(characterState(run, rowanId)?.["archived_at"], "2026-10-01T00:00:00.000Z");

  await expectRaceRefused(
    "add no-active rename-into-name race",
    { action: "add", name: "Orin Vale", class: "mage", spec: "frost" },
    () => { run.stack.database.prepare("UPDATE characters SET first_name = 'orin', last_name = 'vale' WHERE id = ?").run(bramId); },
    /changed after your read/u,
  );
  assert.equal(characterRows(run, MEMBER).filter(row => String(row["first_name"]).toLowerCase() === "orin").length, 1);

  run.stack.database.prepare("UPDATE characters SET archived_at = '2026-10-01T00:00:00.000Z', is_main = 0 WHERE member_id = ?").run(MEMBER);
  await expectRaceRefused(
    "add no-active exact-name main insert race keeps overrides despite last_insert_rowid",
    { action: "add", name: "Kestrel Pike", class: "rogue", spec: "combat" },
    () => { run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Kestrel', 'Pike', 'paladin', 'holy', 'healer', 1)").run(MEMBER); },
    /changed after your read/u,
  );
  const kestrelRows = characterRows(run, MEMBER).filter(row => row["first_name"] === "Kestrel");

  assert.equal(kestrelRows.length, 1);
  assert.equal(kestrelRows[0]?.["class"], "paladin");

  let unrelatedInserted = false;

  const addedAfterUnrelated = await run.json("write", "manage_my_characters", { action: "add", name: "Lark Wren", class: "priest", spec: "shadow" }, {
    beforeBatch: () => {
      unrelatedInserted = true;
      run.stack.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Cairn', 'Stone', 'warrior', 'arms', 'melee', 0)").run(MEMBER);
    },
  });

  assert.equal(unrelatedInserted, true);
  assert.equal(addedAfterUnrelated.outcome, "added");
  assert.equal(characterRows(run, MEMBER).some(row => row["first_name"] === "Lark" && row["archived_at"] === null), true);
  assert.equal(characterRows(run, MEMBER).some(row => row["first_name"] === "Cairn" && row["archived_at"] === null), true);

  seedOverrides(run, MEMBER);
  const lark = await readCharacter(run, "Lark");

  assert.equal((await run.json("write", "manage_my_characters", { action: "main", ...lark })).outcome, "main_set");
  assert.equal(overrideCount(run, MEMBER), 0, "successful promote clears all overrides");
  seedOverrides(run, MEMBER);
  run.stack.database.prepare("INSERT OR REPLACE INTO addon_seen_characters (member_id, name_key, name, class) VALUES (?, 'lark wren', 'Lark Wren', 'priest')").run(MEMBER);
  const larkMain = await readCharacter(run, "Lark");

  assert.equal((await run.json("write", "manage_my_characters", { action: "remove", ...larkMain })).outcome, "removed");
  assert.equal(overrideCount(run, MEMBER), 0, "successful main remove clears all overrides");
  assert.equal(Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM addon_seen_characters WHERE member_id = ? AND name_key = 'lark wren'").get(MEMBER)?.["n"]), 0);
});

test("signup reminders use private settings and reject a mixed invalid change", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  const preferences = () => run.stack.database.prepare("SELECT id, signup_reminders, timezone FROM members WHERE id IN (?, ?) ORDER BY id").all(MEMBER, OTHER).map(row => ({ ...row }));
  const before = preferences();

  assert.equal((await run.call("write", "set_my_signup_reminders", { on: false })).status, 404);
  assert.equal(AGENT_TOOLS.set_my_settings.private, true);

  for (const invalid of [{ timezone: "Mars/Olympus" }, { memberId: OTHER }, { surveys: "bad" }]) {
    assert.ok((await run.json("write", "set_my_settings", { signupReminders: "off", ...invalid })).error);
    assert.deepEqual(preferences(), before);
  }

  assert.equal((await run.json("write", "set_my_settings", { signupReminders: "off", timezone: "America/New_York" })).outcome, "saved");
  assert.deepEqual(preferences(), before.map(row => row["id"] === MEMBER ? { ...row, signup_reminders: 0, timezone: "America/New_York" } : row));
});

test("settings: a time zone and the survey; a bad zone or an empty call changes nothing", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());

  const saved = await run.json("write", "set_my_settings", { timezone: "America/New_York", surveys: "off" });
  assert.equal(saved.outcome, "saved");
  const row = run.stack.database.prepare("SELECT timezone, survey_optin, survey_optout FROM members WHERE id = ?").get(MEMBER);
  assert.equal(row?.["timezone"], "America/New_York");
  assert.equal(Number(row?.["survey_optin"]), 0);
  assert.equal(Number(row?.["survey_optout"]), 1);
  assert.equal((await run.json("write", "set_my_settings", { timezone: "America/New_York" })).outcome, "unchanged", "a repeat reports unchanged");

  assert.match((await run.json("write", "set_my_settings", { timezone: "Mars/Olympus" })).error ?? "", /time zone/u);
  assert.match((await run.json("write", "set_my_settings", {})).error ?? "", /Nothing was changed/u);
  assert.equal(run.stack.database.prepare("SELECT timezone FROM members WHERE id = ?").get(MEMBER)?.["timezone"], "America/New_York");
});

test("chat cannot change old monthly answers even with a saved invitation", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  const rows = () => run.stack.database.prepare("SELECT time_used, expectations, fairness, comment FROM survey_responses WHERE member_id = ?").all(MEMBER);

  run.stack.database.prepare("INSERT INTO jobs (id, job_key, kind, state, payload, created_at, updated_at) VALUES (?, ?, 'raid_command_post', 'done', '{}', ?, ?)").run(`survey:2026-11:${MEMBER}`, `survey:2026-11:${MEMBER}`, BEFORE, BEFORE);
  run.stack.database.prepare("UPDATE members SET survey_optin = 1 WHERE id = ?").run(MEMBER);

  run.stack.database.prepare("INSERT INTO survey_responses VALUES ('2026-11', ?, 2, 2, 2, NULL, ?)").run(MEMBER, BEFORE);
  const change = { timeUsed: 5, expectations: 4, fairness: 3, comment: "Later start." };
  assert.equal((await run.call("read", "answer_member_survey", change)).status, 404);
  assert.equal((await run.call("write", "answer_member_survey", change)).status, 404);
  assert.equal((await run.call("write", "answer_member_survey", { ...change, memberId: OTHER })).status, 404);
  assert.equal((await run.json("write", "set_my_settings", { surveys: "off" })).outcome, "saved");
  assert.equal((await run.call("write", "answer_member_survey", change)).status, 404);
  assert.deepEqual(rows().map(row => [row["time_used"], row["expectations"], row["fairness"], row["comment"]]), [[2, 2, 2, null]], "one answer for each member and month");
});

test("the news ping: on gives the role, a repeat changes nothing, off takes it, and the role is the caller's own", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  await run.call("read", "my_characters", {});
  const NEWS_ROLE = "810000000000000001";
  const roles = new Set<string>();
  const touched: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (url.pathname.endsWith("/roles") && method === "GET") return Response.json([{ id: NEWS_ROLE, name: "Forever News" }]);

    if (url.pathname.includes("/members/") && url.pathname.includes("/roles/")) {
      touched.push(url.pathname);

      if (method === "PUT") roles.add(NEWS_ROLE); else roles.delete(NEWS_ROLE);

      return new Response(null, { status: 204 });
    }

    return Response.json({ roles: [...roles] });
  };

  const tool = (effectTools(run.stack.env, characterTools(run.stack.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: MEMBER, requestId: "news-1", now: BEFORE }))).find(item => item.definition.function.name === "set_my_settings");

  assert.ok(tool);
  assert.match(await runPure(tool.run(JSON.stringify({ newsPing: "on" }), undefined)), /You're in\. I'll ping you/u);
  assert.match(await runPure(tool.run(JSON.stringify({ newsPing: "on" }), undefined)), /in already/u);
  assert.match(await runPure(tool.run(JSON.stringify({ newsPing: "off" }), undefined)), /No more daily news pings/u);
  assert.match(await runPure(tool.run(JSON.stringify({ newsPing: "off" }), undefined)), /nothing changed/u);
  assert.match(await runPure(tool.run(JSON.stringify({ newsPing: "maybe" }), undefined)), /Nothing was changed/u);
  assert.ok(touched.every(path => path.includes(`/members/${MEMBER}/roles/`)), "only the caller's own role changes");
  assert.equal(touched.length, 2);
});

test("settings: retired memory and forget options are rejected and keep stored records intact", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  const rows = () => Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM member_memory WHERE member_id = ?").get(MEMBER)?.["n"]);
  const member = () => ({ ...run.stack.database.prepare("SELECT timezone, memory_off FROM members WHERE id = ?").get(MEMBER) });

  run.stack.database.prepare("INSERT INTO member_memory (member_id, text, source_request_id, source_channel_id, created_at, last_used_at) VALUES (?, 'synthetic note', 'r1', NULL, ?, ?)").run(MEMBER, BEFORE, BEFORE);
  const before = member();

  for (const input of [{ memory: "off" }, { memory: "on" }, { memory: "maybe" }, { timezone: "UTC", memory: "off" }, { forget: "all" }]) {
    assert.equal((await run.json("write", "set_my_settings", input)).error, SET_MY_SETTINGS_INVALID_MESSAGE, JSON.stringify(input));
  }

  assert.equal(rows(), 1, "rejected memory arguments preserve stored memory rows");
  assert.deepEqual(member(), before, "rejected memory arguments preserve timezone and memory_off");
});

function seedPlan(run: Opened): void {
  const db = run.stack.database;
  db.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Anetheron', 1, 'progress')").run();
  db.prepare("INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at) VALUES (1, 'Anetheron', '900000000000000001', '900000000000000002', ?, ?)").run(BEFORE, BEFORE);
  db.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, set_by, set_at) VALUES (1, 'Anetheron', ?, 'interrupt 2', ?, ?)").run(MEMBER, RAID_LEAD, BEFORE);
}

test("raid prep: the plan shows only the caller's assignment, ready is marked once, and a note is kept once", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedPlan(run);

  run.stack.database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, set_by, set_at) VALUES (1, 'Anetheron', ?, 'guard the portal', ?, ?)").run(TANK_LEAD, RAID_LEAD, BEFORE);

  const bossReply = await run.call("read", "raid_plan", { boss: "Anetheron" });
  assert.doesNotMatch(bossReply.text, /guard the portal/u);
  const boss = Schema.decodeUnknownSync(looseStruct({ yourAssignment: Schema.NullOr(Schema.String), markedReady: Schema.Boolean, thread: Schema.String }))(JSON.parse(bossReply.text));
  assert.equal(boss.yourAssignment, "interrupt 2");
  assert.equal(boss.markedReady, false);
  assert.match(boss.thread, /900000000000000001$/u);
  const wholeReply = await run.call("read", "raid_plan", {});
  assert.doesNotMatch(wholeReply.text, /guard the portal/u);
  const whole = Schema.decodeUnknownSync(looseStruct({ bossesWithPlans: Schema.Array(Schema.String), yourAssignments: Schema.Array(looseStruct({ boss: Schema.String })) }))(JSON.parse(wholeReply.text));
  assert.deepEqual(whole.bossesWithPlans, ["Anetheron"]);
  assert.equal(whole.yourAssignments.length, 1);
  assert.equal(JSON.parse((await run.call("read", "raid_plan", { boss: "Nobody" })).text).plan, null);

  assert.equal((await run.json("write", "mark_boss_ready", { boss: "Anetheron" })).outcome, "ready");
  assert.equal((await run.json("write", "mark_boss_ready", { boss: "Anetheron" })).outcome, "unchanged");
  assert.ok((await run.json("write", "mark_boss_ready", { boss: "Missing Boss" })).error);
});

test("a member without a raid rank gets no raid prep, and cannot see the roster", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedPlan(run);
  run.stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(MEMBER);

  assert.ok(JSON.parse((await run.call("read", "raid_plan", {})).text).error);
  assert.ok((await run.json("write", "mark_boss_ready", { boss: "Anetheron" })).error);
  assert.ok((await run.json("write", "post_raid_roster", {})).error);
  assert.equal(jobCount(run, "raid-command:roster-show:%"), 0);
});

test("post_raid_roster is a private lookup of the confirmed roster: it posts no signups, in #raid or anywhere", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");

  const first = await run.json("write", "post_raid_roster", {}, { callId: "roster-1" });
  assert.equal(first.outcome, "none");
  assert.match(first.message ?? "", /No roster is confirmed yet\. .*#official-raids\. Nothing was posted\./u);
  assert.equal((await run.json("write", "post_raid_roster", {}, { callId: "roster-2" })).outcome, "none");
  assert.equal(jobCount(run, "raid-command:%"), 0, "a lookup queues nothing");
  assert.ok((await run.json("write", "post_raid_roster", { raid: 99 })).error);
});

test("every officer tool is refused for a member in the API, and nothing changes", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  await run.call("read", "raid_schedule", { limit: 1 });
  const before = jobCount(run, "%");

  const calls: readonly (readonly [string, string, ToolArguments])[] = [
    ["write", "record_attendance", { raid: 1, memberId: OTHER, status: "present" }], ["read", "raid_check", {}], ["write", "draft_raid", { action: "roster" }], ["write", "draft_raid", { action: "plan" }],
    ["write", "draft_raid", { action: "review" }], ["write", "assign_boss_duty", { boss: "A", memberId: OTHER, duty: "x" }], ["write", "set_class_seats", { role: "healer", classes: ["Paladin"] }],
    ["write", "record_loot_award", { raid: 1, memberId: OTHER, item: "x", boss: "y", reason: "z" }],
    ["write", "review_loot_items", { item: "x" }], ["write", "start_loot_season", { confirm: true }], ["write", "set_member_rank", { memberId: OTHER, rank: "trial" }], ["write", "set_member_crew", { memberId: OTHER, crew: "onyx" }], ["write", "open_trial_review", { memberId: OTHER }],
    ["write", "manage_loot_incident", { action: "record", item: "x", summary: "y" }], ["write", "manage_loot_incident", { action: "resolve", id: 1, resolution: "z" }], ["read", "loot_incidents", {}],
    ["write", "mark_bench", { raid: 1, memberId: OTHER }], ["read", "raid_attendance", { raid: 1 }],
  ];

  const status = () => run.stack.database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"];
  const original = status();
  assert.ok(original);
  assert.match((await run.json("write", "cancel_run", { raid: 1, reason: "x" })).error ?? "", /officer/iu);
  assert.equal(status(), original);

  for (const [family, tool, args] of calls) assert.equal((await run.call(family, tool, args)).status, 403, tool);
  assert.equal(jobCount(run, "%"), before);
  assert.equal(run.stack.database.prepare("SELECT rank FROM members WHERE id = ?").get(OTHER)?.["rank"], "raider");
  assert.equal(Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM raids").get()?.["n"]), 3);
});

test("an officer who is no longer an officer is refused on the next call", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  assert.equal((await run.call("read", "raid_check", {})).status, 200);
  run.stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(RAID_LEAD);
  assert.equal((await run.call("read", "raid_check", {})).status, 403);
  const status = () => run.stack.database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"];
  const original = status();
  assert.ok(original);
  assert.match((await run.json("write", "cancel_run", { raid: 1, reason: "x" })).error ?? "", /officer/iu);
  assert.equal(status(), original);
});

test("an officer cancels a raid night; the notice posts once; a started raid changes nothing", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");

  const created = { raid: { id: Number(run.stack.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status) VALUES ('2026-12-31T02:00:00Z', '2026-12-31T04:00:00Z', 'Hyjal Summit', 'Hyjal Summit', 20, 1, 'planned')").run().lastInsertRowid) } };

  assert.equal((await run.json("write", "cancel_run", { raid: created.raid.id, reason: "our tank is out" }, { callId: "cancel-1" })).outcome, "cancelled");
  assert.equal((await run.json("write", "cancel_run", { raid: created.raid.id, reason: "our tank is out" }, { callId: "cancel-2" })).outcome, "unchanged");
  assert.equal(jobCount(run, `raid-command:raid-cancel:${created.raid.id}`), 1);
  assert.ok((await run.json("write", "cancel_run", { raid: 1, reason: "late" }, { now: DURING })).error, "a raid that started cannot be cancelled");
  assert.ok((await run.json("write", "cancel_run", { raid: 9999, reason: "x" })).error);
});

test("attendance: the Raid Lead records it; a minute count is checked; a tank lead and an early call are refused", async t => {
  const run = open(RAID_LEAD);
  const tankLead = open(TANK_LEAD, run.stack);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");

  assert.ok((await run.json("write", "record_attendance", { raid: 1, memberId: OTHER, status: "present" })).error, "the raid has not started");
  assert.ok((await run.json("write", "record_attendance", { raid: 1, memberId: OTHER, status: "late" }, { now: DURING })).error, "late needs minutes");
  const done = await run.json("write", "record_attendance", { raid: 1, memberId: OTHER, status: "late", minutes: 20 }, { now: DURING });
  assert.equal(done.outcome, "recorded");
  assert.deepEqual(run.stack.database.prepare("SELECT status, minutes FROM attendance WHERE raid_id = 1 AND member_id = ?").all(OTHER).map(row => [row["status"], Number(row["minutes"])]), [["late", 20]]);
  assert.equal((await run.json("write", "record_attendance", { raid: 1, memberId: OTHER, status: "late", minutes: 20 }, { now: DURING })).outcome, "recorded");
  assert.equal(Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM attendance WHERE raid_id = 1 AND member_id = ?").get(OTHER)?.["n"]), 1);
  assert.match((await tankLead.json("write", "record_attendance", { raid: 1, memberId: OTHER, status: "present" }, { now: DURING })).error ?? "", /Raid Lead/u);
  assert.ok((await run.json("write", "record_attendance", { raid: 1, memberId: "7019999999999999999", status: "present" }, { now: DURING })).error);
  assert.ok((await run.json("write", "record_attendance", { raid: 1, memberId: "nobody", status: "present" }, { now: DURING })).error);
});

test("the raid check reads the seats and the unread assignments for an officer", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedPlan(run);

  const check = Schema.decodeUnknownSync(looseStruct({ report: Schema.String }))(JSON.parse((await run.call("read", "raid_check", {})).text));
  assert.match(check.report, /Raid check/u);
  assert.match(check.report, /Anetheron/u);
  assert.match(check.report, /0\/1 read/u);
});

test("the roster draft posts one proposal for a repeat of the call, and another officer can open the same draft", async t => {
  const run = open(RAID_LEAD);
  const tankLead = open(TANK_LEAD, run.stack);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");

  const chief = "300000000000000088";

  Object.assign(run.stack.env, { DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: chief });
  const first = await run.json("write", "draft_raid", { action: "roster" }, { callId: "draft-1" });

  assert.equal(run.stack.database.prepare("SELECT json_extract(payload, '$.channel_id') AS channel FROM jobs WHERE id LIKE 'raid-command:roster-proposal:%'").get()?.["channel"], chief);
  assert.equal(first.outcome, "drafted");
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 1);
  assert.equal((await run.json("write", "draft_raid", { action: "roster" }, { callId: "draft-1" })).outcome, "drafted");
  assert.equal(Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"]), 1);
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 1);
  assert.equal((await tankLead.json("write", "draft_raid", { action: "roster" })).outcome, "drafted");
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 1);
  assert.ok((await run.json("write", "draft_raid", { action: "roster", raid: 99 })).error);
});

test("the proposal card identifies a named roster and a default rebuild after a new signup", async t => {
  const run = open(RAID_LEAD);
  const { database } = run.stack;

  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  database.exec("DELETE FROM signups WHERE raid_id = 1");
  database.prepare("UPDATE members SET rank = 'raider' WHERE id IN (?, ?)").run(MEMBER, OTHER);
  const main = characterRows(run, OTHER).find(row => row["is_main"] === 1);
  const character = `${main?.["first_name"]} ${main?.["last_name"]}`;
  const request = { action: "roster", raid: 1 };

  assert.equal((await run.json("write", "draft_raid", { ...request, seats: [{ character }] })).outcome, "drafted");
  const later = new Date(Date.parse(BEFORE) + 60_000).toISOString();

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT 1, member_id, id, 'in', ? FROM characters WHERE member_id = ? AND is_main = 1").run(later, MEMBER);
  assert.equal((await run.json("write", "draft_raid", request, { now: later })).outcome, "drafted");
  const cards = database.prepare("SELECT json_extract(payload, '$.message.embeds[0].description') AS body FROM jobs WHERE id LIKE 'raid-command:roster-proposal:%' ORDER BY rowid").all();

  assert.equal(cards.length, 2);
  assert.match(String(cards[0]?.["body"]), /^Officer list\n/u);
  assert.match(String(cards[1]?.["body"]), /^Signups and crew defaults\n/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = 1").get()?.["n"], 1);
});

async function pressRoster(run: Opened, actorId: string, customId: string, id: string) {
  const { env, transport } = run.stack;

  const response = await runPrepared(env, prepareRaidCommandComponent({
    id, type: 3, actorId, token: "test", channelId: env.DISCORD_OFFICERS_CHANNEL_ID ?? null, customId, values: new Map(), selectedValues: [], messageId: null,
  }, { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: BEFORE, context: { waitUntil() {} } }));

  return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response?.json()).data.content;
}

test("an officer replaces a held raid crew draft with the supplied characters and confirms only that list", async t => {
  const run = open(RAID_LEAD);
  const { database } = run.stack;

  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  database.exec("DELETE FROM signups WHERE raid_id = 1; UPDATE raids SET title = 'Onyx Hyjal', held_until = starts_at WHERE id = 1; UPDATE members SET crew = NULL");
  database.prepare("UPDATE members SET crew = 'onyx', rank = 'raider' WHERE id = ?").run(MEMBER);
  database.prepare("UPDATE members SET crew = 'amber', rank = 'raider' WHERE id = ?").run(OTHER);
  const main = characterRows(run, OTHER).find(row => row["is_main"] === 1);
  const character = `${main?.["first_name"]} ${main?.["last_name"]}`;
  database.prepare("UPDATE characters SET class = 'druid', role = 'healer' WHERE member_id = ? AND is_main = 1").run(OTHER);
  const draft = (seats: readonly { character: string; role?: string }[]) => run.json("write", "draft_raid", { action: "roster", raid: 1, seats });
  const buttons = () => database.prepare("SELECT json_extract(payload, '$.message.components[0].components[1].custom_id') AS confirm_id, json_extract(payload, '$.message.components[0].components[0].custom_id') AS swap_id, json_extract(payload, '$.message.components[0].components[0].disabled') AS disabled FROM jobs WHERE id LIKE 'raid-command:roster-proposal:%' ORDER BY rowid").all();

  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");
  assert.equal((await draft([{ character, role: "tank" }])).outcome, "drafted");
  assert.equal((await draft([{ character, role: "tank" }])).outcome, "drafted");
  assert.match((await draft([{ character: "Missing Character" }])).error ?? "", /Missing Character/iu);
  assert.ok((await draft([])).error);
  assert.equal(buttons().length, 2, "no duplicate or fallback card");
  assert.equal(buttons()[1]?.["disabled"], 1, "no swap without a reserve");

  const press = (index: number, control = "confirm_id") => pressRoster(run, TANK_LEAD, String(buttons()[index]?.[control]), `press-${index}`);

  assert.match(await press(0, "swap_id"), /out of date/u);
  assert.doesNotMatch(await press(0), /^Roster confirmed/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = 1").get()?.["n"], 0);
  assert.match(await press(1), /^Roster confirmed/u);
  assert.deepEqual(database.prepare("SELECT member_id FROM signups WHERE raid_id = 1").all().map(row => row["member_id"]), [OTHER]);
  assert.equal(database.prepare("SELECT p.role FROM raid_roster_proposal_members p JOIN raid_roster_proposals r ON r.id = p.proposal_id WHERE r.status = 'confirmed' AND p.member_id = ?").get(OTHER)?.["role"], "tank");
  assert.equal(database.prepare("SELECT role FROM characters WHERE member_id = ? AND is_main = 1").get(OTHER)?.["role"], "healer");
  assert.equal(jobCount(run, "raid-command:roster-confirmed:%"), 0);
});

test("an officer drafts the crew without signups and a second officer confirms the seats used by strategy", async t => {
  const run = open(TANK_LEAD);
  const { database, env } = run.stack;

  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  Object.assign(env, { DISCORD_RAID_SIGNUPS_CHANNEL_ID: OFFICIAL_RAIDS });
  database.exec("DELETE FROM signups WHERE raid_id = 1");
  database.exec("UPDATE raids SET title = 'Onyx Hyjal' WHERE id = 1");
  database.exec("UPDATE members SET crew = NULL");
  database.prepare("UPDATE members SET crew = 'onyx', rank = 'raider' WHERE id = ?").run(MEMBER);
  database.prepare("UPDATE members SET crew = 'amber', rank = 'raider' WHERE id = ?").run(OTHER);
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");
  assert.equal((await runTestEffect(env.DB, readStrategyRoster(1))).outcome, "unconfirmed");
  assert.equal(jobCount(run, "raid-command:roster-confirmed:%"), 0);
  assert.equal((await run.json("write", "post_raid_roster", { raid: 1 })).outcome, "none", "nothing is public or shown before an officer confirms");
  const job = database.prepare("SELECT payload FROM jobs WHERE id LIKE 'raid-command:roster-proposal:%'").get();
  const customId = Schema.decodeUnknownSync(Schema.String)(database.prepare("SELECT json_extract(?, '$.message.components[0].components[1].custom_id') AS button").get(String(job?.["payload"]))?.["button"]);

  const press = (actorId: string) => pressRoster(run, actorId, customId, "press");

  assert.match(await press(MEMBER), /Only current officers/u);
  assert.match(await press(RAID_LEAD), /^Roster confirmed\. The roster is scheduled for #official-raids 48 hours before the raid\.$/u);
  await runTestEffect(env, publishDueLegacyRosters(env, "2026-12-12T01:59:59Z"));
  assert.equal(jobCount(run, "raid-command:roster-confirmed:%"), 0);
  await runTestEffect(env, publishDueLegacyRosters(env, "2026-12-12T02:00:00Z"));
  await runTestEffect(env, publishDueLegacyRosters(env, "2026-12-12T02:05:00Z"));
  assert.equal(jobCount(run, "raid-command:roster-confirmed:%"), 1);
  const posted = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String }))(JSON.parse(String(database.prepare("SELECT payload FROM jobs WHERE id LIKE 'raid-command:roster-confirmed:%'").get()?.["payload"])));

  assert.equal(posted.channel_id, OFFICIAL_RAIDS, "the confirmed roster goes to #official-raids, never #raid");
  assert.notEqual(posted.channel_id, env.DISCORD_RAID_CHANNEL_ID);
  assert.match(await press(TANK_LEAD), /already confirmed/u);
  assert.match(await press(MEMBER), /Only current officers/u);
  const roster = await runTestEffect(env.DB, readStrategyRoster(1));

  assert.equal(roster.outcome, "confirmed");
  const character = characterRows(run, MEMBER).find(row => row["is_main"] === 1);

  assert.deepEqual(roster.seats.map(seat => seat.character), [`${character?.["first_name"]} ${character?.["last_name"]}`]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM attendance").get()?.["n"], 0);

  const lookup = await run.json("write", "post_raid_roster", { raid: 1 });

  assert.equal(lookup.outcome, "confirmed");
  assert.equal(jobCount(run, "raid-command:roster-confirmed:%"), 1, "a lookup by an officer adds no second copy");
  assert.match(lookup.card ?? "", /scheduled for #official-raids/u);
});

test("confirming the roster of an event raid wakes its event once, posts nothing by itself, and a held raid stays private", async t => {
  const run = open(TANK_LEAD);
  const { database, env, transport } = run.stack;
  const woken: string[] = [];

  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  Object.assign(env, { EVENT_OBJECT: { getByName: (id: string) => ({ wake: async () => { woken.push(id); } }) } });
  database.exec("DELETE FROM signups WHERE raid_id = 1");
  database.exec("UPDATE members SET crew = NULL");
  database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(MEMBER);
  database.exec("UPDATE raids SET event_id = 'event-1' WHERE id = 1");
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");
  const job = database.prepare("SELECT payload FROM jobs WHERE id LIKE 'raid-command:roster-proposal:%'").get();
  const customId = Schema.decodeUnknownSync(Schema.String)(database.prepare("SELECT json_extract(?, '$.message.components[0].components[1].custom_id') AS button").get(String(job?.["payload"]))?.["button"]);

  const edits: Request[] = [];
  const work: Promise<unknown>[] = [];

  const press = async () => Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runPrepared(env, prepareRaidCommandComponent({
    id: "press", type: 3, actorId: RAID_LEAD, token: "test", channelId: env.DISCORD_CHIEF_OF_STAFF_CHANNEL_ID ?? env.DISCORD_OFFICERS_CHANNEL_ID ?? null, customId, values: new Map(), selectedValues: [], messageId: "500000000000000099",
  }, { env, transport: withDiscordGlobalLimit(async (url, init) => {
    if (init?.method !== "PATCH") return transport(url, init);
    edits.push(new Request(url, init));

    return Response.json({});
  }, createDiscordGlobalLimit()), now: BEFORE, context: { waitUntil(promise) { work.push(promise); } } })))?.json()).data.content;

  assert.deepEqual(woken, []);
  assert.equal(await press(), "Roster confirmed. The #official-raids card is updating.");
  await Promise.all(work);
  assert.equal(edits.length, 1);
  assert.match(edits[0]?.url ?? "", /messages\/500000000000000099$/u);

  const card = Schema.decodeUnknownSync(Schema.Struct({
    components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) })),
    embeds: Schema.Array(Schema.Struct({ title: Schema.String, description: Schema.String })),
  }))(await edits[0]?.json());

  const controls = card.components.flatMap(row => row.components);
  assert.deepEqual(controls.map(button => button.label), ["Readiness", "Addon sync", "Ask"]);
  assert.match(controls[0]?.custom_id ?? "", /:raid:ready:/u);
  assert.match(controls[1]?.custom_id ?? "", /:raid:sync:/u);
  assert.match(card.embeds[0]?.title ?? "", /Roster confirmed/u);
  assert.doesNotMatch(card.embeds[0]?.description ?? "", /expires|confirm this proposal/u);
  assert.match(String(job?.["payload"]), /It expires <t:\d+:R>/u);
  assert.match(await press(), /already confirmed/u);
  assert.deepEqual(woken, ["event-1"], "the event owns the one card");
  assert.equal(jobCount(run, "raid-command:roster-%"), 1, "only the proposal card in #officers exists");
  assert.equal(jobCount(run, "raid-command:roster-confirmed:%"), 0, "no second post beside the event card");
  assert.equal((await run.json("write", "post_raid_roster", { raid: 1 })).outcome, "confirmed");
  assert.equal(jobCount(run, "raid-command:roster-confirmed:%"), 0);

  Object.assign(env, { EVENT_OBJECT: { getByName: () => ({ wake: async () => { throw new Error("busy"); } }) } });
  assert.match((await run.json("write", "post_raid_roster", { raid: 1 })).card ?? "", /didn't update\. The roster is saved\./u, "a failed wake is told, never swallowed into a post in #raid");
});

test("the plan draft starts once, and says plainly when it is not set up", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  Reflect.deleteProperty(run.stack.env, "PREP_DRAFT");

  assert.match((await run.json("write", "draft_raid", { action: "plan" })).error ?? "", /not set up/u);
  const batches: unknown[] = [];

  Object.assign(run.stack.env, { PREP_DRAFT: { createBatch: async (options: unknown[]) => batches.push(...options) && [] }, DISCORD_RAID_LEADERSHIP_CHANNEL_ID: "300000000000000006" });
  assert.equal((await run.json("write", "draft_raid", { action: "plan" }, { callId: "plan-1" })).outcome, "started");
  assert.equal((await run.json("write", "draft_raid", { action: "plan" }, { callId: "plan-1" })).outcome, "unchanged");
  assert.equal(Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM prep_ai_drafts").get()?.["n"]), 1);
  assert.equal(jobCount(run, "prep-draft:%"), 1);
});

test("a boss duty is saved once; an unrostered member, an unknown boss and a tank lead are refused", async t => {
  const run = open(RAID_LEAD);
  const tankLead = open(TANK_LEAD, run.stack);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedPlan(run);
  run.stack.database.prepare("DELETE FROM assignments").run();

  const saved = await run.json("write", "assign_boss_duty", { boss: "anetheron", memberId: OTHER, duty: "interrupt 2" }, { callId: "assign-1" });
  assert.equal(saved.outcome, "saved");
  assert.equal(run.stack.database.prepare("SELECT role_text FROM assignments WHERE raid_id = 1 AND boss = 'Anetheron' AND member_id = ?").get(OTHER)?.["role_text"], "interrupt 2");
  assert.equal((await run.json("write", "assign_boss_duty", { boss: "anetheron", memberId: OTHER, duty: "interrupt 2" }, { callId: "assign-1" })).outcome, "unchanged");
  assert.equal(jobCount(run, "preparation-assignment-%"), 1);

  assert.ok((await run.json("write", "assign_boss_duty", { boss: "Missing Boss", memberId: OTHER, duty: "x" })).error);
  assert.match((await tankLead.json("write", "assign_boss_duty", { boss: "Anetheron", memberId: OTHER, duty: "x" })).error ?? "", /Raid Lead/u);
  run.stack.database.prepare("DELETE FROM signups WHERE member_id = ?").run(MEMBER);
  assert.match((await run.json("write", "assign_boss_duty", { boss: "Anetheron", memberId: MEMBER, duty: "x" })).error ?? "", /not signed up/u);
});

test("planned raid groups: saved, cleared and checked for confirmed sign-ups; a bad group, a stranger and a tank lead are refused", async t => {
  const run = open(RAID_LEAD);
  const tankLead = open(TANK_LEAD, run.stack);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const groupOf = (member: string) => run.stack.database.prepare("SELECT raid_group FROM signups WHERE raid_id = 1 AND member_id = ?").get(member)?.["raid_group"];
  run.stack.database.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id IN (?, ?)").run(MEMBER, OTHER);
  run.stack.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, NULL, 'in', ?), (1, ?, NULL, 'out', ?)").run(MEMBER, BEFORE, OTHER, BEFORE);

  const saved = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, updated: Schema.Finite, skipped: Schema.Array(Schema.String) }))(JSON.parse((await run.call("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: 3 }, { memberId: OTHER, group: 4 }] })).text));
  assert.equal(saved.outcome, "saved");
  assert.equal(saved.updated, 1);
  assert.deepEqual(saved.skipped, [OTHER]);
  assert.equal(groupOf(MEMBER), 3);
  assert.equal(groupOf(OTHER), null, "a member who is not confirmed gets no group");
  run.stack.database.prepare("UPDATE signups SET state = 'in' WHERE raid_id = 1 AND member_id = ?").run(OTHER);
  run.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(BEFORE, OTHER);
  assert.equal((await run.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: OTHER, group: 4 }] })).outcome, "unchanged");
  assert.equal(groupOf(OTHER), null, "an archived member cannot be assigned from an old signup");

  assert.equal((await run.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: 3 }] })).outcome, "unchanged");
  assert.equal((await run.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: 8 }] })).outcome, "saved");
  assert.equal(groupOf(MEMBER), 8);
  assert.equal((await run.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: null }] })).outcome, "saved");
  assert.equal(groupOf(MEMBER), null);

  assert.equal((await run.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: 5 }] })).outcome, "saved");

  for (const bad of [0, 9, 2.5, "3"]) assert.ok((await run.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: bad }] })).error, `group ${String(bad)}`);

  for (const bad of [[], [{ memberId: MEMBER, group: 1 }, { memberId: MEMBER, group: 2 }]]) assert.ok((await run.json("write", "set_raid_groups", { raid: 1, assignments: bad })).error);
  assert.equal(groupOf(MEMBER), 5, "a refused call changes nothing");

  assert.match((await tankLead.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: 1 }] })).error ?? "", /Raid Lead/u);
  assert.equal(groupOf(MEMBER), 5);
  assert.ok((await open(MEMBER, run.stack).json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: MEMBER, group: 1 }] })).error);
  assert.equal(groupOf(MEMBER), 5);
});

test("the classes we take are saved for a role; a bad class or role changes nothing", async t => {
  const run = open(TANK_LEAD);
  t.after(() => run.stack.close());

  const saved = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, takes: Schema.Array(Schema.String) }))(JSON.parse((await run.call("write", "set_class_seats", { role: "healer", classes: ["Paladin", "Druid"] })).text));
  assert.equal(saved.outcome, "saved");
  assert.deepEqual(saved.takes, ["Paladin", "Druid"]);
  assert.deepEqual(JSON.parse(String(run.stack.database.prepare("SELECT value FROM settings WHERE key = 'seat_classes'").get()?.["value"])).healer, ["paladin", "druid"]);
  assert.ok((await run.json("write", "set_class_seats", { role: "healer", classes: ["Monk"] })).error);
  assert.ok((await run.json("write", "set_class_seats", { role: "support", classes: ["Paladin"] })).error);
  assert.deepEqual(JSON.parse(String(run.stack.database.prepare("SELECT value FROM settings WHERE key = 'seat_classes'").get()?.["value"])).healer, ["paladin", "druid"]);
});

test("loot: only the GM starts a season; an award is recorded once; a second copy needs a flag; a non-loot officer is refused", async t => {
  const gm = open(GM);
  const officer = open(RAID_LEAD, gm.stack);
  t.after(() => gm.stack.close());
  gm.stack.setRaids("base");
  gm.stack.database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Anetheron', 1, 'progress')").run();

  assert.match((await officer.json("write", "start_loot_season", { confirm: true })).error ?? "", /GM/u);
  assert.ok((await gm.json("write", "start_loot_season", {})).error, "no confirm, no season");
  assert.equal((await gm.json("write", "start_loot_season", { confirm: true, name: "Season 1" })).outcome, "started");
  assert.equal((await gm.json("write", "start_loot_season", { confirm: true })).outcome, "open_already");

  const award = { raid: 1, memberId: OTHER, item: "Fixture Blade", boss: "Anetheron", reason: "highest credit" };
  assert.match((await officer.json("write", "record_loot_award", award, { now: AFTER_DEADLINE })).error ?? "", /Loot & Gear/u);
  assert.match((await gm.json("write", "record_loot_award", award, { now: DURING })).error ?? "", /addon books the loot/u, "the addon books a live raid");
  assert.equal(Number(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM loot").get()?.["n"]), 0);
  assert.equal((await gm.json("write", "record_loot_award", award, { now: AFTER_DEADLINE, callId: "award-1" })).outcome, "ok");
  assert.equal((await gm.json("write", "record_loot_award", award, { now: AFTER_DEADLINE, callId: "award-1" })).outcome, "already_recorded");
  assert.equal(Number(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM loot").get()?.["n"]), 1);
  assert.equal(jobCount(gm, "gear-loot-review:%"), 1);
  assert.equal((await gm.json("write", "record_loot_award", award, { now: AFTER_DEADLINE, callId: "award-2" })).outcome, "unchanged", "a new call for the same award is not a second award");
  assert.equal((await gm.json("write", "record_loot_award", { ...award, item: "  fixture blade  " }, { now: AFTER_DEADLINE, callId: "award-2b" })).outcome, "unchanged", "duplicate guard trims and folds case in D1");
  assert.equal(Number(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM loot").get()?.["n"]), 1);
  assert.equal(jobCount(gm, "gear-loot-review:%"), 1);
  assert.equal((await gm.json("write", "record_loot_award", { ...award, secondCopy: true }, { now: AFTER_DEADLINE, callId: "award-3" })).outcome, "ok");
  assert.equal(Number(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM loot").get()?.["n"]), 2);
  assert.match((await gm.json("write", "record_loot_award", { ...award, secondCopy: true }, { now: DURING, callId: "award-live-second" })).error ?? "", /addon books the loot/u, "secondCopy bypasses only the duplicate check");
  assert.ok((await gm.json("write", "record_loot_award", { ...award, item: "Other Item", boss: "No Boss" }, { now: AFTER_DEADLINE })).error);
  assert.ok((await gm.json("write", "record_loot_award", { ...award, item: "Third Item", memberId: "7019999999999999999" }, { now: AFTER_DEADLINE })).error);
  assert.ok((await gm.json("write", "record_loot_award", { ...award, item: "Fourth Item" }, { now: BEFORE })).error, "the raid has not started");
});

test("the prized list changes for the GM and is refused for an officer without the loot duty", async t => {
  const gm = open(GM);
  const officer = open(RAID_LEAD, gm.stack);
  t.after(() => gm.stack.close());

  assert.equal((await gm.json("write", "review_loot_items", { item: "Fixture Blade" })).outcome, "saved");
  assert.equal((await gm.json("write", "review_loot_items", { item: "Fixture Blade", list: "remove" })).outcome, "saved");
  assert.match((await officer.json("write", "review_loot_items", { item: "Fixture Blade" })).error ?? "", /Loot & Gear/u);
  assert.ok((await gm.json("write", "review_loot_items", { item: "x", list: "toggle" })).error);
});

test("must fail: the chat tool review_loot_items takes an item id like /officer loot prized", async t => {
  const gm = open(GM);
  t.after(() => gm.stack.close());
  const db = gm.stack.database;

  db.prepare("INSERT INTO qm_items (item_id, name, quality, status) VALUES (7001, 'Crown of Ids', 4, 'ordinary')").run();
  assert.equal((await gm.json("write", "review_loot_items", { item: "7001" }, { callId: "id-add" })).outcome, "saved");
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7001").get()?.["status"], "prized");
  assert.equal((await gm.json("write", "review_loot_items", { item: "7001", list: "remove" }, { callId: "id-remove" })).outcome, "saved");
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7001").get()?.["status"], "ordinary");
  assert.match((await gm.json("write", "review_loot_items", { item: "7001", list: "remove" }, { callId: "id-remove-again" })).error ?? "", /7001 was not on the prized list/u, "Remove needs a prized row: a known ordinary item is not a success");
  assert.match((await gm.json("write", "review_loot_items", { item: "Crown of Ids", list: "remove" }, { callId: "name-remove-ordinary" })).error ?? "", /Crown of Ids was not on the prized list/u);
  assert.match((await gm.json("write", "review_loot_items", { item: "9999" }, { callId: "id-none" })).error ?? "", /No item with id 9999/u);
  assert.match((await gm.json("write", "review_loot_items", { item: "Nothing Here", list: "remove" }, { callId: "name-none" })).error ?? "", /Nothing Here was not on the prized list/u);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM qm_items WHERE name IN ('7001', '9999')").get()?.["n"]), 0);
});

test("must fail: retrying review_loot_items or /officer loot prized with the same call identity replays the first result without overwriting a newer change", async t => {
  const gm = open(GM);
  const lootOfficer = open(RAID_LEAD, gm.stack);
  t.after(() => gm.stack.close());
  const db = gm.stack.database;

  db.prepare("UPDATE members SET duties = ? WHERE id = ?").run('["loot"]', RAID_LEAD);
  db.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'closed', 's1', ?, ?), (2, 'Season 2', 'open', 's1', ?, ?)").run(GM, BEFORE, GM, BEFORE);
  db.prepare(`INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES
    (7001, 'Crown of Ids', 4, 'ordinary', NULL),
    (7002, 'Plain Ring', 4, 'unreviewed', NULL),
    (7003, 'Plain Boots', 4, 'unreviewed', NULL),
    (7005, 'Settled Helm', 4, 'ordinary', NULL)`).run();
  db.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (91, ?, ?, 'Hyjal', 25, 0, 'done')").run(BEFORE, DURING);
  db.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-91', ?, 'hash-91', 'fixture', ?)").run(GM, BEFORE);
  db.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at) VALUES (91, 'collecting', ?, ?)").run(DURING, DURING);
  db.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at) VALUES ('ev-91', 'dev-91', 'inst-91', 1, 'award', ?, '{\"item_id\":7005}', 1, 91, ?)").run(Math.floor(Date.parse(DURING) / 1_000), DURING);

  const itemState = (itemId: number) => ({ ...db.prepare("SELECT status, season_id, reviewed_by, reviewed_at FROM qm_items WHERE item_id = ?").get(itemId) });
  const revision = () => Number(db.prepare("SELECT revision FROM qm_prized_revision WHERE id = 1").get()?.["revision"] ?? 0);

  const singleFirst = await gm.json("write", "review_loot_items", { item: "7001" }, { callId: "single-add-1", now: BEFORE });
  assert.equal(singleFirst.outcome, "saved");
  const singleRemoved = await lootOfficer.json("write", "review_loot_items", { item: "7001", list: "remove" }, { callId: "officer-remove-1", now: DURING });
  assert.equal(singleRemoved.outcome, "saved");
  const revAfterRemove = revision();

  assert.deepEqual(await gm.json("write", "review_loot_items", { item: "7001" }, { callId: "single-add-1", now: AFTER }), singleFirst);
  assert.deepEqual(itemState(7001), { status: "ordinary", season_id: null, reviewed_by: RAID_LEAD, reviewed_at: DURING });
  assert.equal(revision(), revAfterRemove);
  assert.deepEqual(await lootOfficer.json("write", "review_loot_items", { item: "7001", list: "remove" }, { callId: "officer-remove-1", now: AFTER }), singleRemoved);

  const batchFirst = await gm.json("write", "review_loot_items", { prized: ["7002"], restOrdinary: true }, { callId: "batch-1", now: BEFORE });
  assert.equal(batchFirst.outcome, "saved");
  assert.equal((await lootOfficer.json("write", "review_loot_items", { ordinary: ["7002"] }, { callId: "officer-batch-1", now: DURING })).outcome, "saved");
  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7004, 'Late Cape', 4, 'unreviewed', NULL)").run();
  const revAfterBatch = revision();

  assert.deepEqual(await gm.json("write", "review_loot_items", { prized: ["7002"], restOrdinary: true }, { callId: "batch-1", now: AFTER }), batchFirst);
  assert.deepEqual(itemState(7002), { status: "ordinary", season_id: null, reviewed_by: RAID_LEAD, reviewed_at: DURING });
  assert.equal(itemState(7004).status, "unreviewed");
  assert.equal(revision(), revAfterBatch);

  const restOnlyFirst = await gm.json("write", "review_loot_items", { restOrdinary: true }, { callId: "rest-only-1", now: BEFORE });
  assert.equal(restOnlyFirst.outcome, "saved");
  assert.deepEqual(await gm.json("write", "review_loot_items", { restOrdinary: true }, { callId: "rest-only-1", now: AFTER }), restOnlyFirst);
  assert.equal(itemState(7004).status, "ordinary");

  const seasonFirst = await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["7002"] } }, { callId: "season-1", now: BEFORE });
  assert.equal(seasonFirst.outcome, "saved");
  assert.equal((await lootOfficer.json("write", "review_loot_items", { season: { name: "Season 1", items: ["7002"] } }, { callId: "officer-season-1", now: DURING })).outcome, "saved");
  assert.deepEqual(await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["7002"] } }, { callId: "season-1", now: AFTER }), seasonFirst);
  assert.equal(itemState(7002).season_id, 1);

  const settleFirst = await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["7005"] } }, { callId: "settle-1", now: BEFORE });
  assert.equal(settleFirst.outcome, "saved");
  assert.equal(jobCount(gm, "addon-settle:91:%"), 1);
  assert.deepEqual(await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["7005"] } }, { callId: "settle-1", now: AFTER }), settleFirst);
  assert.equal(jobCount(gm, "addon-settle:91:%"), 1);

  const allFirst = await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "season-all-1", now: BEFORE });
  assert.equal(allFirst.outcome, "saved");
  assert.match(allFirst.message ?? "", /3 items are in Season 2 now/u);
  assert.deepEqual(await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "season-all-1", now: AFTER }), allFirst);

  let raceWinner: typeof reply.Type | undefined;

  const raceReplay = await gm.json("write", "review_loot_items", { item: "7003" }, {
    callId: "race-1",
    now: BEFORE,
    beforeBatch: async () => {
      raceWinner = await gm.json("write", "review_loot_items", { item: "7003" }, { callId: "race-1", now: BEFORE });
      assert.equal((await lootOfficer.json("write", "review_loot_items", { item: "7003", list: "remove" }, { callId: "officer-race-1", now: DURING })).outcome, "saved");
    },
  });

  assert.ok(raceWinner);
  assert.deepEqual(raceReplay, raceWinner);
  assert.deepEqual(itemState(7003), { status: "ordinary", season_id: 2, reviewed_by: RAID_LEAD, reviewed_at: DURING });

  const separate = await gm.json("write", "review_loot_items", { item: "7003" }, { callId: "separate-1", now: AFTER });
  assert.equal(separate.outcome, "saved");
  assert.equal(itemState(7003).status, "prized");

  const runSlash = async (id: string, actorId: string, values: Record<string, string>, now: string): Promise<string> => {
    const response = await runPrepared(gm.stack.env, prepareLootCommand(
      { id, actorId, token: "t", channelId: "300000000000000001", name: "qm", path: ["qm", "prized"], values: new Map(Object.entries(values)), users: {} },
      { env: gm.stack.env, context: { waitUntil(): void {} }, transport: withDiscordGlobalLimit(gm.stack.transport, createDiscordGlobalLimit()), now },
    ));

    assert.ok(response);

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response.json()).data.content;
  };

  const slashFirst = await runSlash("800000000000000001", GM, { item: "7004", list: "add" }, BEFORE);
  assert.match(slashFirst, /prized list/u);
  assert.match(await runSlash("800000000000000002", RAID_LEAD, { item: "7004", list: "remove" }, DURING), /off the prized list/u);
  const revAfterSlashRemove = revision();
  assert.equal(await runSlash("800000000000000001", GM, { item: "7004", list: "add" }, AFTER), slashFirst);
  assert.equal(itemState(7004).status, "ordinary");
  assert.equal(revision(), revAfterSlashRemove);

  const slashSeasonFirst = await runSlash("800000000000000003", GM, { item: "7004", list: "season", season: "Season 1" }, BEFORE);
  assert.match(slashSeasonFirst, /1 item is in Season 1 now/u);
  assert.match(await runSlash("800000000000000004", RAID_LEAD, { item: "7004", list: "season", season: "Season 2" }, DURING), /1 item is in Season 2 now/u);
  assert.equal(await runSlash("800000000000000003", GM, { item: "7004", list: "season", season: "Season 1" }, AFTER), slashSeasonFirst);
  assert.equal(itemState(7004).season_id, 2);
});

test("must fail: retrying allNeedingSeason after an empty first call replays nothing mapped without mapping later items", async t => {
  const gm = open(GM);
  t.after(() => gm.stack.close());
  const db = gm.stack.database;

  db.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'closed', 's1', ?, ?), (2, 'Season 2', 'open', 's1', ?, ?)").run(GM, BEFORE, GM, BEFORE);
  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7001, 'Mapped Crown', 4, 'ordinary', 1)").run();

  const seasonOf = (itemId: number) => db.prepare("SELECT season_id FROM qm_items WHERE item_id = ?").get(itemId)?.["season_id"] ?? null;
  const receiptCount = () => Number(db.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls WHERE kind = 'season'").get()?.["n"]);

  const legacy = await runEffect(gm.stack.env.DB, mapItemSeason({ member_id: GM }, { refs: [], season: "Season 2", now: BEFORE }));
  assert.deepEqual(legacy, { outcome: "ok", value: { changed: 0, missing: 0, raidIds: [] } });
  assert.equal(receiptCount(), 0, "a call without a call key writes no receipt");

  const first = await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "empty-all-1", now: BEFORE });
  assert.equal(first.outcome, "saved");
  assert.equal(first.message, "Every item has a season. Nothing was changed for seasons.");

  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7009, 'Late Ring', 4, 'unreviewed', NULL)").run();

  const retry = await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "empty-all-1", now: AFTER });
  assert.deepEqual(retry, first);
  assert.equal(seasonOf(7009), null);
  assert.equal(receiptCount(), 1);

  const separate = await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "empty-all-2", now: AFTER });
  assert.equal(separate.outcome, "saved");
  assert.match(separate.message ?? "", /1 item is in Season 2 now/u);
  assert.equal(seasonOf(7009), 2);

  let raceWinner: typeof reply.Type | undefined;

  const raceReplay = await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, {
    callId: "empty-all-race-1",
    now: BEFORE,
    beforeBatch: async () => {
      db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7010, 'Race Ring', 4, 'unreviewed', NULL)").run();
      raceWinner = await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "empty-all-race-1", now: BEFORE });
    },
  });

  assert.ok(raceWinner);
  assert.deepEqual(raceReplay, raceWinner);
  assert.equal(seasonOf(7010), 2);
});

test("must fail: empty restOrdinary saves a no-change review receipt, season-only writes no review receipt, and ambiguous item names are refused before writes", async t => {
  const gm = open(GM);
  t.after(() => gm.stack.close());
  const db = gm.stack.database;

  db.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'closed', 's1', ?, ?), (2, 'Season 2', 'open', 's1', ?, ?)").run(GM, BEFORE, GM, BEFORE);
  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7001, 'Mapped Crown', 4, 'ordinary', 1)").run();

  const reviewReceiptCount = () => Number(db.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls WHERE kind = 'review'").get()?.["n"]);
  const seasonReceiptCount = () => Number(db.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls WHERE kind = 'season'").get()?.["n"]);
  const revision = () => Number(db.prepare("SELECT revision FROM qm_prized_revision WHERE id = 1").get()?.["revision"] ?? 0);

  const seasonOnly = await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["7001"] } }, { callId: "season-only-check", now: BEFORE });

  assert.equal(seasonOnly.outcome, "saved");
  assert.equal(seasonReceiptCount(), 1);
  assert.equal(reviewReceiptCount(), 0, "a season-only call does not write a review receipt");

  const emptyRestFirst = await gm.json("write", "review_loot_items", { restOrdinary: true }, { callId: "empty-rest-1", now: BEFORE });

  assert.equal(emptyRestFirst.outcome, "saved");
  assert.equal(revision(), 0);
  assert.equal(reviewReceiptCount(), 1);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM qm_prized_log").get()?.["n"]), 0);

  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7011, 'Late Drop', 4, 'unreviewed', NULL)").run();

  const emptyRestRetry = await gm.json("write", "review_loot_items", { restOrdinary: true }, { callId: "empty-rest-1", now: AFTER });

  assert.deepEqual(emptyRestRetry, emptyRestFirst);
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7011").get()?.["status"], "unreviewed");

  const emptyRestSeparate = await gm.json("write", "review_loot_items", { restOrdinary: true }, { callId: "empty-rest-2", now: AFTER });

  assert.equal(emptyRestSeparate.outcome, "saved");
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7011").get()?.["status"], "ordinary");

  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7022, 'Twin Ring', 4, 'unreviewed', NULL), (7021, 'Twin Ring', 4, 'ordinary', NULL)").run();

  const combinedAmbiguous = await gm.json("write", "review_loot_items", {
    prized: ["7011"],
    season: { name: "Season 2", items: ["Twin Ring"] },
  }, { callId: "ambig-combo-1", now: AFTER });

  assert.match(combinedAmbiguous.error ?? "", /7021, 7022/u);
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7011").get()?.["status"], "ordinary", "season ambiguity stops before saving the review");
  assert.equal(db.prepare("SELECT season_id FROM qm_items WHERE item_id = 7021").get()?.["season_id"], null);
  assert.equal(db.prepare("SELECT season_id FROM qm_items WHERE item_id = 7022").get()?.["season_id"], null);

  const singleFirst = await gm.json("write", "review_loot_items", { item: "Late Drop" }, { callId: "single-before-dup", now: BEFORE });

  assert.equal(singleFirst.outcome, "saved");
  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7012, 'Late Drop', 4, 'unreviewed', NULL)").run();
  const singleReplay = await gm.json("write", "review_loot_items", { item: "Late Drop" }, { callId: "single-before-dup", now: AFTER });

  assert.deepEqual(singleReplay, singleFirst, "a saved receipt replays even after another variant appears");
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7012").get()?.["status"], "unreviewed");

  const removeAmbiguous = await gm.json("write", "review_loot_items", { item: "Late Drop", list: "remove" }, { callId: "remove-ambig-1", now: AFTER });

  assert.match(removeAmbiguous.error ?? "", /7011, 7012/u);
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7011").get()?.["status"], "prized");

  const conflictSeason = await gm.json("write", "review_loot_items", {
    prized: ["7012"],
    season: { name: "Season 2", items: ["7012"], allNeedingSeason: true },
  }, { callId: "conflict-season-1", now: AFTER });

  assert.match(conflictSeason.error ?? "", /not both/u);
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7012").get()?.["status"], "unreviewed");
  assert.equal(db.prepare("SELECT season_id FROM qm_items WHERE item_id = 7012").get()?.["season_id"], null);

  const bulkRest = await gm.json("write", "review_loot_items", { restOrdinary: true }, { callId: "bulk-rest-ids", now: AFTER });

  assert.equal(bulkRest.outcome, "saved");
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7012").get()?.["status"], "ordinary");
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7022").get()?.["status"], "ordinary");

  const bulkSeason = await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "bulk-season-ids", now: AFTER });

  assert.equal(bulkSeason.outcome, "saved");
  assert.equal(db.prepare("SELECT season_id FROM qm_items WHERE item_id = 7021").get()?.["season_id"], 2);
  assert.equal(db.prepare("SELECT season_id FROM qm_items WHERE item_id = 7022").get()?.["season_id"], 2);
});

test("must fail: combined review with allNeedingSeason refuses ambiguous name-only rows before writing, and season-only replay keeps original revision", async t => {
  const gm = open(GM);
  t.after(() => gm.stack.close());
  const db = gm.stack.database;

  db.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'closed', 's1', ?, ?), (2, 'Season 2', 'open', 's1', ?, ?)").run(GM, BEFORE, GM, BEFORE);
  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7030, 'Season Only Ring', 4, 'ordinary', NULL)").run();

  const seasonOnlyFirst = await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["7030"] } }, { callId: "season-rev-1", now: BEFORE });

  assert.equal(seasonOnlyFirst.outcome, "saved");
  assert.equal(seasonOnlyFirst.revision, 0);

  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (7032, 'Clean Sword', 4, 'unreviewed', 1)").run();
  const unrelatedReview = await gm.json("write", "review_loot_items", { prized: ["7030"] }, { callId: "unrelated-bump", now: DURING });

  assert.equal(unrelatedReview.outcome, "saved");
  assert.equal(unrelatedReview.revision, 1);

  const seasonOnlyReplay = await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["7030"] } }, { callId: "season-rev-1", now: AFTER });

  assert.deepEqual(seasonOnlyReplay, seasonOnlyFirst);
  assert.equal(seasonOnlyReplay.revision, 0);

  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (NULL, 'Mixed Crown', NULL, 'prized', NULL), (7031, 'Mixed Crown', 4, 'ordinary', NULL)").run();
  const revBeforeCombined = Number(db.prepare("SELECT revision FROM qm_prized_revision WHERE id = 1").get()?.["revision"] ?? 0);

  const combinedBulk = await gm.json("write", "review_loot_items", {
    prized: ["7032"],
    season: { name: "Season 2", allNeedingSeason: true },
  }, { callId: "bulk-ambig-combined", now: AFTER });

  assert.match(combinedBulk.error ?? "", /7031/u);
  assert.equal(db.prepare("SELECT status FROM qm_items WHERE item_id = 7032").get()?.["status"], "unreviewed", "bulk season ambiguity stops before saving the review");
  assert.equal(Number(db.prepare("SELECT revision FROM qm_prized_revision WHERE id = 1").get()?.["revision"] ?? 0), revBeforeCombined);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM qm_item_review_calls WHERE call_key = 'agent-bulk-ambig-combined'").get()?.["n"]), 0);
});

test("new drops are listed and reviewed in chat, a change applies from the next raid, and a member reads the published list", async t => {
  const gm = open(GM);
  const officer = open(RAID_LEAD, gm.stack);
  const member = open(MEMBER, gm.stack);
  t.after(() => gm.stack.close());
  const db = gm.stack.database;

  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_raid_id, first_boss, first_seen_at) VALUES (5001, 'Fixture Blade', 4, 'unreviewed', NULL, 'Anetheron', '2026-09-23T01:00:00.000Z'), (5002, 'Plain Ring', 4, 'unreviewed', NULL, 'Anetheron', '2026-09-23T01:01:00.000Z')").run();

  const listed = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Finite, items: Schema.Array(looseStruct({ name: Schema.String, status: Schema.String })) }))(await gm.json("read", "list_loot_items", {}));

  assert.deepEqual(listed.items.map(item => [item.name, item.status]), [["Fixture Blade", "unreviewed"], ["Plain Ring", "unreviewed"]]);
  assert.match((await officer.json("write", "review_loot_items", { prized: ["Fixture Blade"], restOrdinary: true })).error ?? "", /Loot & Gear/u, "an officer without the loot duty changes nothing");

  const saved = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, revision: Schema.Finite, message: Schema.String }))(await gm.json("write", "review_loot_items", { prized: ["5001"], restOrdinary: true }, { callId: "review-1" }));

  assert.equal(saved.outcome, "saved");
  assert.match(saved.message, /applies from the next raid/u);
  assert.deepEqual(db.prepare("SELECT name, status FROM qm_items ORDER BY id").all().map(row => [row["name"], row["status"]]), [["Fixture Blade", "prized"], ["Plain Ring", "ordinary"]]);
  assert.deepEqual(Schema.decodeUnknownSync(looseStruct({ items: Schema.Array(Schema.Unknown) }))(await gm.json("read", "list_loot_items", {})).items, []);
  assert.ok((await gm.json("write", "review_loot_items", {}, { callId: "review-2" })).error, "an empty review changes nothing");

  const published = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.Finite, prized: Schema.Array(looseStruct({ name: Schema.String })) }))(await member.json("read", "prized_loot_list", {}));

  assert.equal(published.version, saved.revision);
  assert.deepEqual(published.prized.map(entry => entry.name), ["Fixture Blade"]);
  assert.equal("assigned" in published, false);
  assert.ok(!(await member.call("read", "list_loot_items", {})).text.includes("Plain Ring"), "a member cannot list the review queue");
});

test("a GM can publish Taldramir and run the start check in one DM without activating it", async t => {
  const gm = open(GM);
  t.after(() => gm.stack.close());
  const standings = "300000000000000077";
  Object.assign(gm.stack.env, { DISCORD_LOOT_STANDINGS_CHANNEL_ID: standings });

  const publish = {
    action: "publish", classes: ["PRIEST", "SHAMAN", "DRUID"], roles: ["healer"],
    components: [{ item_id: 266436, quantity: 25 }], reason: "Priest, Shaman and Druid healer mains only.",
  };

  for (const action of [publish, { action: "check" }]) {
    const result = await gm.call("write", "manage_legendary_chain", action, { callId: action.action });
    assert.equal(result.status, 200);
    assert.match(result.text, action.action === "publish" ? /version 1 applies/u : /verified receipts/u);
  }

  const db = gm.stack.database;
  assert.equal(jobCount(gm, "legendary:post:%"), 1);
  assert.equal(jobCount(gm, "legendary:activation-notice:%"), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:%' AND json_extract(payload, '$.channel_id') = ?").get(standings)?.["n"], 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qm_chain_activation").get()?.["n"], 0);
});

test("Legendary chat tools share core rules, preserve caller access and requestId receipts, and guard copy decision privacy", async t => {
  const gm = open(GM);
  const officer = open(RAID_LEAD, gm.stack);
  const member = open(MEMBER, gm.stack);
  const other = open(OTHER, gm.stack);
  t.after(() => gm.stack.close());
  gm.stack.setRaids("base");

  const memberAttempt = await member.call("write", "manage_legendary_chain", { action: "check" });
  assert.equal(memberAttempt.status, 403);

  const nonLootOfficer = await officer.call("write", "manage_legendary_chain", { action: "invite", memberId: MEMBER, reason: "Synthetic invite" });
  assert.equal(nonLootOfficer.status, 403);
  assert.match(nonLootOfficer.text, /Only the Loot & Gear Officer or the GM can do this/u);

  const invited = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, dm: Schema.Struct({ memberId: Schema.String, text: Schema.String, button: Schema.Literal("invite"), id: Schema.Finite }) }), strictFields)(JSON.parse((await gm.call("write", "manage_legendary_chain", { action: "invite", memberId: MEMBER, reason: "Synthetic invite" }, { callId: "leg-invite-1" })).text));

  assert.equal(invited.dm.memberId, MEMBER);
  assert.equal(jobCount(gm, "legendary:invite:%"), 1);

  const foreignConfirm = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }), strictFields)(JSON.parse((await other.call("write", "my_legendary", { action: "confirm_invite", record: invited.dm.id })).text));
  assert.match(foreignConfirm.text, /couldn't find that record for you/u);

  const ownConfirm = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }), strictFields)(JSON.parse((await member.call("write", "my_legendary", { action: "confirm_invite", record: invited.dm.id }, { callId: "leg-confirm-1" })).text));
  assert.match(ownConfirm.text, /You're in/u);

  const retryDeclare = () => member.call("write", "my_legendary", { action: "declare" }, { callId: "leg-declare-1" });
  assert.match((await retryDeclare()).text, /recorded that you have the Bough/u);
  assert.match((await retryDeclare()).text, /recorded that you have the Bough/u);
  assert.equal(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM qm_chain_events WHERE member_id = ? AND kind = 'holder'").get(MEMBER)?.["n"], 1);

  const copy = "1:Synthetic-audit:266151:1";
  gm.stack.database.prepare("INSERT INTO qm_chain_copies (copy_key, raid_id, chain_id, first_slot_key, recorded_at, decision) VALUES (?, 1, 1, 'Synthetic-audit:1', ?, ?)")
    .run(copy, BEFORE, JSON.stringify({ state: "delivered", main: "Zorptwin Glimmerfist", unreported: [], record: { loot_open_at: null, audit: [{ position: 1, member: "Zorptwin Glimmerfist", tier: "recruit", reason: "Selected" }], receipts: [], custody: [], transfers: [] } }));

  const read = Schema.decodeUnknownSync(looseStruct({ copies: Schema.Array(looseStruct({ copy_key: Schema.String, decision: Schema.NullOr(Schema.String) })) }))(JSON.parse((await member.call("read", "legendary_chains", { copy })).text));
  assert.equal(read.copies[0]?.copy_key, copy);
  assert.match(read.copies[0]?.decision ?? "", /Zorptwin Glimmerfist/u);

  gm.stack.queryAnswers.set("zorptwin", "Public page.");

  for (const name of ["zorptwin glimmerfist"]) member.stack.database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name) VALUES (?, ?, ?)").run(MEMBER, name, name);
  const leaked = await member.call("read", "web_search", { scope: "general", query: "zorptwin glimmerfist" });
  assert.match(leaked.text, /private guild data/u);
});

test("rule 36: in chat the GM opens the next season and sets the season of items, with the same replies as Discord", async t => {
  const gm = open(GM);
  const officer = open(RAID_LEAD, gm.stack);
  t.after(() => gm.stack.close());
  const db = gm.stack.database;

  assert.equal((await gm.json("write", "start_loot_season", { confirm: true, name: "Season 1" })).outcome, "started");
  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (5001, 'Fixture Blade', 4, 'ordinary', 1), (5002, 'Plain Ring', 4, 'unreviewed', NULL)").run();
  const one = Schema.decodeUnknownSync(looseStruct({ items: Schema.Array(looseStruct({ name: Schema.String, line: Schema.String })), seasons: Schema.Array(Schema.Unknown) }))(await gm.json("read", "list_loot_items", { filter: "all" }));

  assert.equal(one.seasons.length, 1);
  assert.ok(!one.items.some(item => item.line.includes("season")), "one season: no season shows");

  assert.match((await officer.json("write", "start_loot_season", { confirm: true, name: "Season 2" })).error ?? "", /Loot & Gear/u, "an officer without the loot duty does not open a season");
  const next = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, from: Schema.NullOr(Schema.String), message: Schema.String }))(await gm.json("write", "start_loot_season", { confirm: true, name: "Season 2" }));

  assert.equal(next.outcome, "started");
  assert.equal(next.from, "Season 1");
  assert.match(next.message, /Season 2 is open\.\nNo new draw\. Each ledger starts in the closing order of Season 1/u);
  assert.equal((await gm.json("write", "start_loot_season", { confirm: true, name: "Season 2" })).outcome, "open_already");
  assert.match((await gm.json("write", "start_loot_season", { confirm: true, name: "Season 1" })).error ?? "", /exists already/u);

  const two = Schema.decodeUnknownSync(looseStruct({ items: Schema.Array(looseStruct({ name: Schema.String, season: Schema.NullOr(Schema.String), line: Schema.String })) }))(await gm.json("read", "list_loot_items", { filter: "all" }));

  assert.deepEqual(two.items.map(item => [item.name, item.season]), [["Fixture Blade", "Season 1"], ["Plain Ring", null]]);
  assert.match(two.items.find(item => item.name === "Plain Ring")?.line ?? "", /needs a season/u);
  assert.deepEqual(Schema.decodeUnknownSync(looseStruct({ items: Schema.Array(looseStruct({ name: Schema.String })) }))(await gm.json("read", "list_loot_items", { filter: "needsSeason" })).items.map(item => item.name), ["Plain Ring"]);

  assert.match((await officer.json("write", "review_loot_items", { season: { name: "Season 2", items: ["Plain Ring"] } })).error ?? "", /Loot & Gear/u);
  const reviewTool = (effectTools(gm.stack.env, lootGearOfficerTools(gm.stack.env, withDiscordGlobalLimit(gm.stack.transport, createDiscordGlobalLimit()), { requester: GM, requestId: "review-text", now: DURING }))).find(item => item.definition.function.name === "review_loot_items");

  assert.match(reviewTool?.definition.function.description ?? "", /an award that waited for the season books at once, in the saved order, unless that season is closed: then it goes to the officers as a conflict/u, "the tool text names the closed season");
  assert.match((await gm.json("write", "review_loot_items", { season: { name: "Nope", items: ["Plain Ring"] } })).error ?? "", /No loot season has that name/u);
  const mapped = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, message: Schema.String }))(await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: ["5002"] } }, { callId: "map-1" }));

  assert.equal(mapped.outcome, "saved");
  assert.match(mapped.message, /Saved\. 1 item is in Season 2 now\./u);
  assert.equal(db.prepare("SELECT season_id FROM qm_items WHERE item_id = 5002").get()?.["season_id"], 2);
  assert.deepEqual(Schema.decodeUnknownSync(looseStruct({ items: Schema.Array(Schema.Unknown) }))(await gm.json("read", "list_loot_items", { filter: "needsSeason" })).items, []);

  assert.match((await gm.json("write", "review_loot_items", { season: { name: "Season 2", items: [] } })).error ?? "", /Nothing was changed/u, "a season with no items and no allNeedingSeason changes nothing");
  assert.match(Schema.decodeUnknownSync(looseStruct({ message: Schema.String }))(await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "map-2" })).message, /Every item has a season/u);
  db.prepare("INSERT INTO qm_items (item_id, name, quality, status, season_id) VALUES (5003, 'Plain Cape', 4, 'unreviewed', NULL), (5004, 'Plain Belt', 4, 'unreviewed', NULL)").run();
  assert.match((await officer.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } })).error ?? "", /Loot & Gear/u, "Set all needs the Loot & Gear duty too");
  assert.match(Schema.decodeUnknownSync(looseStruct({ message: Schema.String }))(await gm.json("write", "review_loot_items", { season: { name: "Season 2", allNeedingSeason: true } }, { callId: "map-3" })).message, /2 items are in Season 2 now/u);
  assert.deepEqual(db.prepare("SELECT season_id FROM qm_items WHERE item_id IN (5003, 5004) ORDER BY item_id").all().map(row => row["season_id"]), [2, 2]);
});

test("an officer picks the award copy of a loot incident from the latest awards, and an unknown copy records nothing", async t => {
  const officer = open(TANK_LEAD);
  const stranger = open(MEMBER, officer.stack);
  t.after(() => officer.stack.close());
  officer.stack.setRaids("base");

  const award = officer.stack.database.prepare(`INSERT INTO addon_awards (slot_key, raid_id, ord, item_id, item_name, boss, winner_name, winner_member_id, state, settled_at)
    VALUES (?, 1, ?, 7001, 'Fixture Blade', 'Anetheron', NULL, NULL, 'unclaimed', '2026-09-23T00:00:00.000Z')`);

  award.run("Creature-0-1:1", 1);
  award.run("Creature-0-1:2", 2);

  const listed = Schema.decodeUnknownSync(Schema.Struct({ copies: Schema.Array(looseStruct({ copy: Schema.String, raid: Schema.Finite, item: Schema.String, line: Schema.String })) }))(JSON.parse((await officer.call("read", "loot_incidents", { show: "copies" })).text));

  assert.deepEqual(listed.copies.map(row => [row.copy, row.raid, row.item]), [["Creature-0-1:2", 1, "Fixture Blade"], ["Creature-0-1:1", 1, "Fixture Blade"]]);

  const saved = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, line: Schema.String }))(await officer.json("write", "manage_loot_incident", { action: "record", kind: "wrong_delivery", summary: "The first copy went to the wrong player.", copy: "Creature-0-1:1" }, { callId: "copy-1" }));

  assert.equal(saved.outcome, "recorded");
  assert.match(saved.line, /Fixture Blade/u, "the copy names the item");
  assert.deepEqual(officer.stack.database.prepare("SELECT raid_id, slot_key FROM loot_incidents").all().map(row => [row["raid_id"], row["slot_key"]]), [[1, "Creature-0-1:1"]], "the incident is about the copy and its raid");

  assert.ok((await officer.json("write", "manage_loot_incident", { action: "record", summary: "x", copy: "nothing" }, { callId: "copy-2" })).error, "an unknown copy records nothing");
  assert.equal(Number(officer.stack.database.prepare("SELECT COUNT(*) AS n FROM loot_incidents").get()?.["n"]), 1);
  assert.ok(!(await stranger.call("read", "loot_incidents", { show: "copies" })).text.includes("Creature-0-1"), "a member sees no award copy");
});

test("an officer records a loot incident once and resolves it once; the member reads it; the facts never change", async t => {
  const officer = open(TANK_LEAD);
  const member = open(OTHER, officer.stack);
  const stranger = open(MEMBER, officer.stack);
  t.after(() => officer.stack.close());
  officer.stack.setRaids("base");

  const args = { kind: "wrong_delivery", item: "Fixture Blade", summary: "Traded to the wrong player.", raid: 1, toMemberId: OTHER } as const;
  const first = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, id: Schema.Finite, line: Schema.String }))(await officer.json("write", "manage_loot_incident", { action: "record", ...args }, { callId: "incident-1" }));
  const again = await officer.json("write", "manage_loot_incident", { action: "record", ...args }, { callId: "incident-1" });

  assert.equal(first.outcome, "recorded");
  assert.match(first.line, /^#\d+ Wrong delivery · Fixture Blade \(to .+\) · Traded to the wrong player\. · open$/u);
  assert.notEqual(again.outcome, undefined, "a repeat of the same call returns the saved result");
  assert.equal(Number(officer.stack.database.prepare("SELECT COUNT(*) AS n FROM loot_incidents").get()?.["n"]), 1, "a repeat records once");
  assert.ok((await officer.json("write", "manage_loot_incident", { action: "record", item: "x" })).error, "what happened is required");

  assert.equal((await officer.json("write", "manage_loot_incident", { action: "resolve", id: first.id, resolution: "Traded back." }, { callId: "resolve-1" })).outcome, "resolved");
  assert.equal((await officer.json("write", "manage_loot_incident", { action: "resolve", id: first.id, resolution: "Other." }, { callId: "resolve-2" })).outcome, "unchanged");
  assert.ok((await officer.json("write", "manage_loot_incident", { action: "resolve", id: 9999, resolution: "x" })).error);

  const listed = Schema.decodeUnknownSync(Schema.Struct({ incidents: Schema.Array(looseStruct({ id: Schema.Finite, resolution: Schema.NullOr(Schema.String) })) }))(JSON.parse((await officer.call("read", "loot_incidents", { show: "all" })).text));
  const mine = Schema.decodeUnknownSync(Schema.Struct({ incidents: Schema.Array(looseStruct({ id: Schema.Finite, resolution: Schema.NullOr(Schema.String), line: Schema.String })) }))(JSON.parse((await member.call("read", "my_loot_incidents", {})).text));
  const theirs = Schema.decodeUnknownSync(Schema.Struct({ incidents: Schema.Array(Schema.Unknown) }))(JSON.parse((await stranger.call("read", "my_loot_incidents", {})).text));

  assert.deepEqual(listed.incidents.map(row => [row.id, row.resolution]), [[first.id, "Traded back."]]);
  assert.deepEqual(mine.incidents.map(row => [row.id, row.resolution]), [[first.id, "Traded back."]], "the to player reads it");
  assert.deepEqual(theirs.incidents, [], "another member reads none");
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ incidents: Schema.Array(Schema.Unknown) }))(JSON.parse((await officer.call("read", "loot_incidents", {})).text)).incidents.length, 0, "a resolved incident is not open");
});

test("an officer marks the bench with minutes from the scheduled start; bad minutes change nothing", async t => {
  const officer = open(TANK_LEAD);
  t.after(() => officer.stack.close());
  officer.stack.setRaids("base");

  const marked = await officer.json("write", "mark_bench", { raid: 1, memberId: OTHER, toMinute: 90 }, { callId: "bench-1" });

  assert.equal(marked.outcome, "marked");
  assert.deepEqual(officer.stack.database.prepare("SELECT from_minute, to_minute FROM raid_bench_marks WHERE raid_id = 1 AND member_id = ?").all(OTHER).map(row => [Number(row["from_minute"]), Number(row["to_minute"])]), [[0, 90]]);
  assert.ok((await officer.json("write", "mark_bench", { raid: 1, memberId: OTHER, fromMinute: 60, toMinute: 30 }, { callId: "bench-2" })).error);
  assert.ok((await officer.json("write", "mark_bench", { raid: 9999, memberId: OTHER }, { callId: "bench-3" })).error);
  assert.equal((await officer.json("write", "mark_bench", { raid: 1, memberId: OTHER, remove: true }, { callId: "bench-4" })).outcome, "removed");
  assert.equal(Number(officer.stack.database.prepare("SELECT COUNT(*) AS n FROM raid_bench_marks").get()?.["n"]), 0);
});

test("the loot addon link code goes to the officer in a direct message and never into the chat reply", async t => {
  const officer = open(TANK_LEAD);
  t.after(() => officer.stack.close());
  const sent: { readonly url: string; readonly body: string }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    sent.push({ url, body: String(init?.body ?? "") });

    return Response.json(url.endsWith("/users/@me/channels") ? { id: "600000000000000042" } : { id: "700000000000000001" });
  };

  const tools = (effectTools(officer.stack.env, lootGearOfficerTools(officer.stack.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: TANK_LEAD, requestId: "link-1", now: BEFORE })));
  const addon = tools.find(tool => tool.definition.function.name === "manage_loot_addon");

  assert.ok(addon);
  const link = () => runPure(addon.run(JSON.stringify({ action: "link" }), { id: "request-link" }));
  const answer = await link();
  assert.equal(await link(), answer);
  assert.equal(sent.filter(call => call.url.endsWith("/messages")).length, 1, "a repeated link request sends only one DM");
  const dm = sent.find(call => call.url.endsWith("/channels/600000000000000042/messages"));
  const code = /`([A-Z0-9]{4}-[A-Z0-9]{4})`/u.exec(dm?.body ?? "")?.[1];

  assert.equal(Schema.decodeUnknownSync(reply)(JSON.parse(answer)).outcome, "sent");
  assert.ok(code, "the direct message holds the code");
  assert.ok(!answer.includes(code), "the chat reply does not hold the code");
  assert.equal(JSON.parse(sent[0]?.body ?? "{}").recipient_id, TANK_LEAD, "the code goes to the caller");

  const failing = (effectTools(officer.stack.env, lootGearOfficerTools(officer.stack.env, withDiscordGlobalLimit(async () => new Response("no", { status: 403 }), createDiscordGlobalLimit()), { requester: TANK_LEAD, requestId: "link-2", now: BEFORE })));
  const refused = await runOptional(failing.find(tool => tool.definition.function.name === "manage_loot_addon")?.run(JSON.stringify({ action: "link" }), undefined)) ?? "";

  assert.match(Schema.decodeUnknownSync(reply)(JSON.parse(refused)).error ?? "", /direct message/u);

  assert.equal(Schema.decodeUnknownSync(reply)(JSON.parse(await runPure(addon.run(JSON.stringify({ action: "unlink" }), undefined)))).outcome, "unchanged");
  assert.equal((await open(MEMBER, officer.stack).call("write", "manage_loot_addon", { action: "link" })).status === 200 && (await open(MEMBER, officer.stack).json("write", "manage_loot_addon", { action: "link" })).error === undefined, false, "a member gets no link code");
});

test("manage_loot_addon held never names a held raid in a public channel, and reads it in the officers channel", async t => {
  const officer = open(TANK_LEAD);
  t.after(() => officer.stack.close());
  await officer.call("read", "my_characters", {});
  const held = Number(officer.stack.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, held_until) VALUES ('2026-12-31T02:00:00Z', '2026-12-31T04:00:00Z', 'Hyjal Summit', 'Hyjal Summit', 20, 0, 'planned', '2026-12-20T18:00:00Z') RETURNING id").get()?.["id"]);
  const officersChannel = officer.stack.env.DISCORD_OFFICERS_CHANNEL_ID;

  assert.ok(officersChannel, "the fixture has an officers channel");

  const run = async (channelId: string | undefined) => {
    const tools = (effectTools(officer.stack.env, lootGearOfficerTools(officer.stack.env, withDiscordGlobalLimit(officer.stack.transport, createDiscordGlobalLimit()), { requester: TANK_LEAD, requestId: `held-${channelId ?? "none"}`, channelId, now: BEFORE })));

    return Schema.decodeUnknownSync(reply)(JSON.parse(await runOptional(tools.find(tool => tool.definition.function.name === "manage_loot_addon")?.run(JSON.stringify({ action: "held", raid: held }), undefined)) ?? "{}"));
  };

  assert.match((await run("123456789012345678")).error ?? "", /No raid matches that/u, "a public channel does not know the held raid");
  assert.match((await run(undefined)).error ?? "", /No raid matches that/u, "no channel does not either");
  assert.doesNotMatch((await run(officersChannel)).error ?? "", /No raid matches that/u, "the officers channel sees it");
});

test("loot_addon_downloads shows the raider installer to a member, adds the uploader for an officer, and says when nothing is published", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  await run.call("read", "my_characters", {});
  const hash = "a".repeat(64);
  const asset = (path: string, size: number) => ({ sha256: hash, size, path });

  const manifest = {
    addon: { ...asset("/downloads/TigerQuartermaster-0.4.0.zip", 11), version: "0.4.0" },
    uploader: { version: "0.2.0", "linux-amd64": asset("/downloads/qm-uploader-0.2.0-linux-amd64", 5) },
    installer: { version: "0.2.0", "windows-amd64": asset("/downloads/qm-installer-0.2.0-windows-amd64.exe", 3) },
  };

  const files = (published: boolean) => ({ async fetch(request: Request) { return published && new URL(request.url).pathname === "/downloads/manifest.json" ? Response.json(manifest) : new Response(null, { status: 404 }); } });
  const read = async (requester: string, published: boolean) => Schema.decodeUnknownSync(looseStruct({ ...replyFields, published: Schema.optional(Schema.Boolean), raiderInstaller: Schema.optional(Schema.NullOr(looseStruct({ builds: Schema.Array(looseStruct({ url: Schema.String })) }))), officerUploader: Schema.optional(Schema.Unknown) }))(JSON.parse(await runOptional((effectTools(run.stack.env, lootGearTools({ ...run.stack.env, ASSETS: files(published) }, { requestId: "synthetic-read", requester, now: BEFORE }))).find(tool => tool.definition.function.name === "loot_addon_downloads")?.run("{}", undefined)) ?? "{}"));

  const asMember = await read(MEMBER, true);
  assert.equal(asMember.published, true);
  assert.match(asMember.raiderInstaller?.builds[0]?.url ?? "", /\/downloads\/qm-installer-0\.2\.0-windows-amd64\.exe$/u);
  assert.equal(asMember.officerUploader, undefined, "a member sees no uploader");

  const asOfficer = await read(RAID_LEAD, true);
  assert.notEqual(asOfficer.officerUploader, undefined, "an officer sees the uploader");

  assert.equal((await read(MEMBER, false)).published, false);
  assert.match((await read("999999999999999999", true)).error ?? "", /active members/u);
  assert.deepEqual(AGENT_TOOLS.loot_addon_downloads, { access: "read", who: "member", where: "anywhere", private: false });
});

test("an officer puts a member in a crew from chat; others, unknown members and bad crews are refused; none takes the member out", async t => {
  const officer = open(RAID_LEAD);
  const member = open(MEMBER, officer.stack);
  t.after(() => officer.stack.close());
  const target = fixtureId("member.m12");
  const crewOf = () => officer.stack.database.prepare("SELECT crew FROM members WHERE id = ?").get(target)?.["crew"];

  const done = await officer.json("write", "set_member_crew", { memberId: target, crew: "amber" }, { callId: "crew-1" });
  assert.equal(done.outcome, "set");
  assert.equal(crewOf(), "amber");
  assert.equal(logLines(officer, "crew:%").length, 1);
  assert.match(logLines(officer, "crew:%")[0] ?? "", /put .* in the Amber crew/u);

  assert.equal((await officer.json("write", "set_member_crew", { memberId: target, crew: "none" })).outcome, "set");
  assert.equal(crewOf(), null);
  assert.match((await officer.json("write", "set_member_crew", { memberId: "7019999999999999999", crew: "onyx" })).error ?? "", /roster/u);
  assert.ok((await officer.json("write", "set_member_crew", { memberId: target, crew: "teal" })).error);
  assert.equal((await member.call("write", "set_member_crew", { memberId: target, crew: "onyx" })).status, 403, "a member who is not an officer is refused");
  assert.equal(crewOf(), null);
});

test("an officer sets a rank; the officer rank, duties, the own rank and unknown members are refused; a repeat is harmless", async t => {
  const officer = open(RAID_LEAD);
  const gm = open(GM, officer.stack);
  t.after(() => officer.stack.close());
  const target = fixtureId("member.m12");

  const done = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, discordRolesUpdated: Schema.Boolean, dmQueued: Schema.Boolean }))(JSON.parse((await officer.call("write", "set_member_rank", { memberId: target, rank: "trial" }, { callId: "rank-1" })).text));
  assert.equal(done.outcome, "set");
  assert.equal(done.dmQueued, true);
  assert.equal(officer.stack.database.prepare("SELECT rank FROM members WHERE id = ?").get(target)?.["rank"], "trial");
  assert.equal(logLines(officer, "rank:%").length, 1);
  assert.match(logLines(officer, "rank:%")[0] ?? "", /Trial/u);
  assert.equal(jobCount(officer, "raid-command:rank:%"), 1);
  assert.equal((await officer.json("write", "set_member_rank", { memberId: target, rank: "trial" })).outcome, "unchanged");
  assert.equal(logLines(officer, "rank:%").length, 1);
  assert.equal(jobCount(officer, "raid-command:rank:%"), 1);

  assert.match((await officer.json("write", "set_member_rank", { memberId: target, rank: "officer" })).error ?? "", /GM/u);
  assert.match((await officer.json("write", "set_member_rank", { memberId: target, rank: "raider", duties: ["loot"] })).error ?? "", /GM/u);
  assert.match((await officer.json("write", "set_member_rank", { memberId: RAID_LEAD, rank: "raider" })).error ?? "", /own rank/u);
  assert.match((await officer.json("write", "set_member_rank", { memberId: fixtureId("member.m03"), rank: "raider" })).error ?? "", /GM/u);
  assert.match((await officer.json("write", "set_member_rank", { memberId: "7019999999999999999", rank: "raider" })).error ?? "", /roster/u);
  assert.ok((await officer.json("write", "set_member_rank", { memberId: target, rank: "gm" })).error);
  assert.equal(officer.stack.database.prepare("SELECT rank FROM members WHERE id = ?").get(target)?.["rank"], "trial");

  assert.equal((await gm.json("write", "set_member_rank", { memberId: target, rank: "raider", duties: ["loot"] })).outcome, "set");
  assert.equal(officer.stack.database.prepare("SELECT duties FROM members WHERE id = ?").get(target)?.["duties"], "[\"loot\"]");
  assert.equal((await gm.json("write", "set_member_rank", { memberId: target, rank: "reserve" })).outcome, "set");
  assert.equal(officer.stack.database.prepare("SELECT duties FROM members WHERE id = ?").get(target)?.["duties"], "[\"loot\"]", "a GM keeps the duties that were not named");
});

test("a trial review opens once for a trial member; a raider, the officer's own trial and a bad id are refused", async t => {
  const officer = open(RAID_LEAD);
  t.after(() => officer.stack.close());
  const trial = fixtureId("member.m12");
  officer.stack.database.prepare("UPDATE members SET rank = 'trial' WHERE id = ?").run(trial);

  const opened = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, reviewId: Schema.Finite }))(JSON.parse((await officer.call("write", "open_trial_review", { memberId: trial })).text));
  assert.equal(opened.outcome, "opened");
  const again = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, reviewId: Schema.Finite }))(JSON.parse((await officer.call("write", "open_trial_review", { memberId: trial })).text));
  assert.equal(again.outcome, "already_open");
  assert.equal(again.reviewId, opened.reviewId);
  assert.match((await officer.json("write", "open_trial_review", { memberId: OTHER })).error ?? "", /not an active trial/u);
  assert.ok((await officer.json("write", "open_trial_review", { memberId: "x" })).error);
  officer.stack.database.prepare("UPDATE members SET rank = 'trial' WHERE id = ?").run(RAID_LEAD);
  assert.equal((await officer.call("write", "open_trial_review", { memberId: RAID_LEAD })).status, 403, "a trial is not an officer, so the call is refused");
});

test("the two raid writes need an explicit raid; none is guessed", async t => {
  const gm = open(GM);
  t.after(() => gm.stack.close());
  gm.stack.setRaids("base");

  for (const [tool, args] of [
    ["record_attendance", { memberId: OTHER, status: "present" }],
    ["record_loot_award", { memberId: OTHER, item: "Fixture Blade", boss: "Anetheron", reason: "highest credit" }],
  ] as const) {
    const answer = await gm.json("write", tool, args, { now: DURING });
    assert.match(answer.error ?? "", /raid id/u, tool);
  }

  assert.equal(Number(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM attendance").get()?.["n"]), 0);
  assert.equal(Number(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM loot").get()?.["n"]), 0);
});

test("a rank call that changes the main is not reported as unchanged", async t => {
  const gm = open(GM);
  t.after(() => gm.stack.close());
  const target = fixtureId("member.m12");
  const main = () => gm.stack.database.prepare("SELECT class, role FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL").get(target);
  const rank = String(gm.stack.database.prepare("SELECT rank FROM members WHERE id = ?").get(target)?.["rank"]);
  const before = main();

  assert.ok(before, "the member has a main");
  const same = await gm.json("write", "set_member_rank", { memberId: target, rank, className: String(before["class"]), raidRole: String(before["role"]) });
  assert.equal(same.outcome, "unchanged");

  const otherClass = String(before["class"]) === "mage" ? "warlock" : "mage";
  const changed = await gm.json("write", "set_member_rank", { memberId: target, rank, className: otherClass, raidRole: "ranged" });

  assert.equal(changed.outcome, "set");
  assert.equal(main()?.["class"], otherClass);
});

test("a held raid (its card never posted) is cancelled with no notice in #raid, and its roster stays private", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const held = Number(run.stack.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, held_until) VALUES ('2026-12-31T02:00:00Z', '2026-12-31T04:00:00Z', 'Hyjal Summit', 'Hyjal Summit', 20, 0, 'planned', '2026-12-20T18:00:00Z') RETURNING id").get()?.["id"]);

  const roster = await run.json("write", "post_raid_roster", { raid: held });

  assert.match(roster.error ?? "", /still held\. Its roster stays private until its card posts\. Nothing was posted\./u);
  assert.equal(jobCount(run, "raid-command:roster-%"), 0, "no roster post is queued");

  const cancelled = await run.json("write", "cancel_run", { raid: held, reason: "our tank is out" }, { callId: "held-cancel" });

  assert.equal(cancelled.outcome, "cancelled");
  assert.match(cancelled.message ?? "", /^Cancelled held raid .*\. Nothing was posted in #raid\.$/u);
  assert.equal(jobCount(run, "raid-command:raid-cancel:%"), 0, "nobody saw the raid, so no notice is queued");
  assert.equal(run.stack.database.prepare("SELECT status FROM raids WHERE id = ?").get(held)?.["status"], "cancelled");
});

test("manage_surveys reaches the GM through the tool API in a DM, and no one else: members, officers and the read family are refused, and nothing is sent", async t => {
  const gm = open(GM);
  const lead = open(RAID_LEAD, gm.stack);
  const member = open(MEMBER, gm.stack);

  t.after(() => gm.stack.close());
  const surveys = looseStruct({ error: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), survey: Schema.optional(looseStruct({ id: Schema.String, version: Schema.Finite, title: Schema.String, audience: Schema.String })), surveys: Schema.optional(Schema.Array(looseStruct({ id: Schema.String, version: Schema.Finite }))) });
  const nothingSent = () => assert.equal(jobCount(gm, "survey-invite:%") + Number(gm.stack.database.prepare("SELECT COUNT(*) AS n FROM survey_recipients").get()?.["n"]), 0);

  const view = await gm.call("write", "manage_surveys", { action: "view" });

  assert.equal(view.status, 200);
  const draft = Schema.decodeUnknownSync(surveys)(JSON.parse(view.text)).surveys?.[0];

  assert.ok(draft, "the monthly draft");
  const edited = Schema.decodeUnknownSync(surveys)(JSON.parse((await gm.call("write", "manage_surveys", { action: "edit", campaign: draft.id, version: draft.version, audience: "amber" })).text));

  assert.equal(edited.outcome, "saved");
  assert.equal(edited.survey?.audience, "amber");
  const before = gm.stack.sim.messages.length;
  const preview = Schema.decodeUnknownSync(surveys)(JSON.parse((await gm.call("write", "manage_surveys", { action: "preview", campaign: draft.id, version: edited.survey?.version ?? 0 })).text));

  assert.equal(preview.outcome, "preview_posted");
  assert.equal(gm.stack.sim.messages.length, before + 1, "the bot posted the preview in the DM");
  assert.match(gm.stack.sim.messages.at(-1)?.content ?? "", /Amber crew/u);
  nothingSent();

  const byLead = await lead.call("write", "manage_surveys", { action: "view" });

  assert.equal(byLead.status, 403);
  assert.match(byLead.text, /Only the GM can do this/u);
  const refused = await member.call("write", "manage_surveys", { action: "view" });

  assert.equal(refused.status, 403);
  assert.match(refused.text, /Only the GM can do this/u);
  assert.equal((await gm.call("read", "manage_surveys", { action: "view" })).status, 403, "it is a write tool");
  nothingSent();
});

const observedLevel = Schema.NullOr(Schema.Finite);

const attendanceReply = looseStruct({
  error: Schema.optional(Schema.String),
  raids: Schema.optional(Schema.Array(looseStruct({ id: Schema.Finite, optional: Schema.Boolean }))),
  raid: Schema.optional(looseStruct({ id: Schema.Finite })),
  attendedCount: Schema.optional(Schema.Finite),
  attended: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, status: Schema.String, signup: Schema.String, source: Schema.String, level: observedLevel }))),
  notAttended: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, status: Schema.String }))),
  confirmedNoRecord: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, signup: Schema.String, level: observedLevel }))),
  attendedWithoutConfirmedSignup: Schema.optional(Schema.Finite),
  otherRaidsThatDay: Schema.optional(Schema.Array(looseStruct({ id: Schema.Finite }))),
  complete: Schema.optional(Schema.Boolean),
  gaps: Schema.optional(Schema.Array(Schema.String)),
  linkedLog: Schema.optional(Schema.Boolean),
  levelsObservedAt: Schema.optional(Schema.NullOr(Schema.String)),
});

interface SeededAttendance {
  readonly attended: readonly string[];
  readonly absent: string;
  readonly unrecorded: string;
  readonly substitutes: readonly string[];
}

function seedHistoricAttendance(run: Opened): SeededAttendance {
  const db = run.stack.database;
  const signed = db.prepare("SELECT s.member_id, s.character_id, m.display_name FROM signups s JOIN members m ON m.id = s.member_id WHERE s.raid_id = 1 ORDER BY s.member_id").all().map(row => ({ member: String(row["member_id"]), character: Number(row["character_id"]), name: String(row["display_name"]) }));
  const insert = db.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?)");
  const at = (index: number) => signed[index] ?? assert.fail("the fixture raid has fourteen signups");
  const present = signed.slice(0, 8);

  for (const row of present) insert.run(row.member, row.character, "present", 120, RAID_LEAD, AFTER, "officer");
  insert.run(at(8).member, at(8).character, "late", 20, RAID_LEAD, AFTER, "addon");
  insert.run(at(9).member, at(9).character, "left_early", 90, RAID_LEAD, AFTER, "officer");
  insert.run(at(10).member, at(10).character, "no_show", null, RAID_LEAD, AFTER, "officer");
  db.prepare("UPDATE signups SET state = 'reserve' WHERE raid_id = 1 AND member_id = ?").run(at(11).member);
  insert.run(at(11).member, at(11).character, "present", 120, RAID_LEAD, AFTER, "officer");
  db.prepare("DELETE FROM signups WHERE raid_id = 1 AND member_id = ?").run(at(12).member);
  insert.run(at(12).member, at(12).character, "present", 120, RAID_LEAD, AFTER, "officer");

  return { attended: [...present, at(8), at(9), at(11), at(12)].map(row => row.name), absent: at(10).name, unrecorded: at(13).name, substitutes: [at(11).name, at(12).name] };
}

const sortedNames = (rows: readonly { readonly name: string }[] | undefined) => (rows ?? []).map(row => row.name).sort();

const askAttendance = async (run: Opened, args: ToolArguments) => Schema.decodeUnknownSync(attendanceReply)(await run.json("read", "raid_attendance", args, { now: AFTER }));

test("raid_attendance gives the recorded names of a past raid by date, with substitutes and gaps, and its count is the guild_facts count", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const seeded = seedHistoricAttendance(run);
  const before = JSON.stringify(run.stack.database.prepare("SELECT * FROM attendance ORDER BY member_id").all());

  const byDate = Schema.decodeUnknownSync(attendanceReply)(await run.json("read", "raid_attendance", { date: "2026-12-13" }, { now: AFTER }));
  assert.equal(byDate.error, undefined);
  assert.equal(byDate.raid?.id, 1);
  assert.deepEqual(sortedNames(byDate.attended), [...seeded.attended].sort());
  assert.equal(byDate.attendedCount, seeded.attended.length);
  assert.deepEqual(sortedNames(byDate.notAttended), [seeded.absent]);
  assert.deepEqual(byDate.attended?.filter(row => row.signup === "reserve" || row.signup === "none").map(row => row.name).sort(), [...seeded.substitutes].sort());
  assert.equal(byDate.attendedWithoutConfirmedSignup, 2);
  assert.equal(byDate.attended?.find(row => row.status === "late")?.source, "addon");
  assert.ok(!sortedNames(byDate.attended).includes(seeded.unrecorded), "a signup with no record is not an attendee");
  assert.ok(!sortedNames(byDate.attended).includes(seeded.absent), "a no show did not attend");
  assert.equal(byDate.complete, false);
  assert.match((byDate.gaps ?? []).join(" "), /1 confirmed signup has no attendance row/u);

  const facts = Schema.decodeUnknownSync(looseStruct({ past: Schema.Array(looseStruct({ id: Schema.Finite, attended: Schema.NullOr(Schema.Finite) })) }))(JSON.parse(await runPure(effectTools(run.stack.env.DB, guildFactsTool({ requester: RAID_LEAD, now: AFTER })).run(JSON.stringify({ topic: "raids" })))));
  assert.equal(byDate.attendedCount, facts.past.find(item => item.id === 1)?.attended);

  const byId = Schema.decodeUnknownSync(attendanceReply)(await run.json("read", "raid_attendance", { raid: 1 }, { now: AFTER }));
  assert.deepEqual(sortedNames(byId.attended), sortedNames(byDate.attended));
  assert.equal(JSON.stringify(run.stack.database.prepare("SELECT * FROM attendance ORDER BY member_id").all()), before, "a read changes no record");
});

test("raid_attendance picks the official raid of a date, and asks when the date does not name exactly one", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedHistoricAttendance(run);

  insertRaid(run, 20, "2026-12-14T03:30:00.000Z", 1);
  const withOptional = await askAttendance(run, { date: "2026-12-13" });
  assert.equal(withOptional.raid?.id, 1, "the official raid wins over an optional one");
  assert.deepEqual(withOptional.otherRaidsThatDay?.map(item => item.id), [20]);

  insertRaid(run, 21, "2026-12-14T03:45:00.000Z", 0);
  const twoOfficial = await askAttendance(run, { date: "2026-12-13" });
  assert.match(twoOfficial.error ?? "", /More than one raid/u);
  assert.deepEqual(twoOfficial.raids?.map(item => item.id), [1, 21]);
  assert.equal(twoOfficial.attended, undefined, "no names until the officer picks the raid");

  insertRaid(run, 22, "2026-12-12T02:00:00.000Z", 1);
  const onlyOptional = await askAttendance(run, { date: "2026-12-11" });
  assert.match(onlyOptional.error ?? "", /optional/u);
  assert.equal(onlyOptional.attended, undefined);

  insertRaid(run, 23, "2026-12-10T02:00:00.000Z", 0, "cancelled");
  assert.match((await askAttendance(run, { date: "2026-12-09" })).error ?? "", /cancelled or has not started/u);
  assert.match((await askAttendance(run, { raid: 23 })).error ?? "", /cancelled or has not started/u);
  assert.match((await askAttendance(run, { date: "2026-12-16" })).error ?? "", /cancelled or has not started/u, "the next raid has not started");
  assert.match((await askAttendance(run, { date: "2026-01-01" })).error ?? "", /No raid matches/u);
});

test("raid_attendance says when a record is missing, unreadable or beside a log, and never fills it from signups or logs", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const db = run.stack.database;

  const empty = await askAttendance(run, { raid: 1 });
  assert.equal(empty.attendedCount, 0);
  assert.deepEqual(empty.attended, [], "fourteen signups are not fourteen attendees");
  assert.equal(empty.complete, false);
  assert.match((empty.gaps ?? []).join(" "), /No attendance is recorded/u);

  const first = db.prepare("SELECT member_id, character_id FROM signups WHERE raid_id = 1 ORDER BY member_id LIMIT 1").get();
  db.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (1, ?, ?, 'ghost', NULL, ?, ?)").run(String(first?.["member_id"]), Number(first?.["character_id"]), RAID_LEAD, AFTER);
  db.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, 'AbCdEfGh12', 'manual', ?, ?)").run(RAID_LEAD, AFTER);
  const odd = await askAttendance(run, { raid: 1 });
  assert.equal(odd.attendedCount, 0);
  assert.match((odd.gaps ?? []).join(" "), /1 recorded row has a status this tool cannot read/u);
  assert.equal(odd.linkedLog, true);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM attendance").get()?.["n"]), 1, "a linked log is not imported into the record");

  const running = Schema.decodeUnknownSync(attendanceReply)(await run.json("read", "raid_attendance", { raid: 1 }, { now: DURING }));
  assert.match((running.gaps ?? []).join(" "), /not over yet/u);
});

function attendanceChannel(lead: Opened, args: ToolArguments) {
  return (requester: string, channelId: string | undefined) => {
    const { env, transport } = lead.stack;

    const tool = effectTools(env, raidOfficerTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester, requestId: "channel-check", channelId, now: AFTER }))
      .find(item => item.definition.function.name === "raid_attendance") ?? assert.fail("the tool is listed");

    return runPure(tool.run(JSON.stringify(args)));
  };
}

test("raid_attendance is for the Raid Lead or GM in the officers channel or a direct message only, and bad input reads nothing", async t => {
  const lead = open(RAID_LEAD);
  const tankLead = open(TANK_LEAD, lead.stack);
  const gm = open(GM, lead.stack);
  t.after(() => lead.stack.close());
  lead.stack.setRaids("base");
  seedHistoricAttendance(lead);

  assert.match((await tankLead.json("read", "raid_attendance", { raid: 1 }, { now: AFTER })).error ?? "", /Raid Lead or the GM/u);
  assert.equal(Schema.decodeUnknownSync(attendanceReply)(await gm.json("read", "raid_attendance", { raid: 1 }, { now: AFTER })).attendedCount, 12);

  const unusable: readonly ToolArguments[] = [{}, { raid: 1, date: "2026-12-13" }, { date: "13-12-2026" }, { date: "2026-12-13", extra: 1 }, { raid: 0 }];

  for (const bad of unusable) assert.ok((await lead.json("read", "raid_attendance", bad, { now: AFTER })).error, JSON.stringify(bad));

  const text = attendanceChannel(lead, { raid: 1 });

  assert.equal(Schema.decodeUnknownSync(attendanceReply)(JSON.parse(await text(RAID_LEAD, fixtureId("channel.officers-chat")))).attendedCount, 12);

  for (const place of [fixtureId("channel.general"), undefined]) {
    const refused = Schema.decodeUnknownSync(attendanceReply)(JSON.parse(await text(RAID_LEAD, place)));
    assert.match(refused.error ?? "", /officers channel or a direct message/u);
    assert.equal(refused.attended, undefined, "no name leaves a public channel");
  }

  lead.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(AFTER, RAID_LEAD);
  assert.match(Schema.decodeUnknownSync(attendanceReply)(JSON.parse(await text(RAID_LEAD, fixtureId("channel.officers-chat")))).error ?? "", /current officers/u);
});

const historyMember = looseStruct({
  name: Schema.String, discord: Schema.optional(Schema.String), character: Schema.NullOr(Schema.String), class: Schema.NullOr(Schema.String), spec: Schema.NullOr(Schema.String), role: Schema.NullOr(Schema.String), level: Schema.NullOr(Schema.Finite),
  attended: Schema.Finite, recordedAbsences: Schema.Finite, missingMarks: Schema.Finite, reserveFillIns: Schema.Finite, signup: Schema.optional(Schema.String), unreadableRows: Schema.optional(Schema.Finite),
});

const historyReply = looseStruct({
  error: Schema.optional(Schema.String),
  basis: Schema.optional(Schema.String),
  scope: Schema.optional(looseStruct({ raids: Schema.String })),
  coverage: Schema.optional(looseStruct({ raids: Schema.Finite, withRecord: Schema.Finite, withoutRecord: Schema.Finite, withoutRecordRaids: Schema.Array(Schema.String) })),
  levelsObservedAt: Schema.optional(Schema.NullOr(Schema.String)),
  matches: Schema.optional(Schema.Finite),
  page: Schema.optional(looseStruct({ offset: Schema.Finite, returned: Schema.Finite, nextOffset: Schema.NullOr(Schema.Finite) })),
  members: Schema.optional(Schema.Array(historyMember)),
  complete: Schema.optional(Schema.Boolean),
  gaps: Schema.optional(Schema.Array(Schema.String)),
});

const FIXTURE_RANGED = ["Fenwick Hale", "Garrick Lowe", "Iolo Brandt", "Nerys Flint", "Osric Vale", "Rosalind Fey", "Sorrel Knox", "Vesper Lane"];

function insertRaid(run: Opened, id: number, startsAt: string, optional: number, status = "planned"): void {
  run.stack.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (?, ?, ?, 'Hyjal Summit', 'Hyjal Summit', 20, ?, ?)").run(id, startsAt, new Date(Date.parse(startsAt) + 7_200_000).toISOString(), optional, status);
}

interface NewMember {
  readonly rank?: string;
  readonly role?: string;
  readonly spec?: string;
  readonly joined?: string;
  readonly left?: string | null;
  readonly archived?: boolean;
}

function addMember(run: Opened, id: string, name: string, options: NewMember = {}): number {
  const db = run.stack.database;
  const [first = name, ...rest] = name.split(" ");
  db.prepare("INSERT INTO members (id, display_name, rank, joined_at, left_at) VALUES (?, ?, ?, ?, ?)").run(id, name, options.rank ?? "raider", options.joined ?? "2026-11-01T00:00:00.000Z", options.left ?? null);
  db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, 'hunter', ?, ?, 1, ?)").run(id, first, rest.join(" "), options.spec ?? "beast mastery", options.role ?? "ranged", options.archived === true ? AFTER : null);

  return Number(db.prepare("SELECT id FROM characters WHERE member_id = ?").get(id)?.["id"]);
}

const memberIdByName = (run: Opened, name: string): string => String(run.stack.database.prepare("SELECT id FROM members WHERE display_name = ?").get(name)?.["id"]);

function mark(run: Opened, raid: number, member: string, status: string, source = "officer", character?: number): void {
  const main = run.stack.database.prepare("SELECT id FROM characters WHERE member_id = ? ORDER BY is_main DESC, id LIMIT 1").get(member)?.["id"];
  run.stack.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)").run(raid, member, character ?? Number(main), status, RAID_LEAD, AFTER, source);
}

function seedScan(run: Opened, names: readonly string[], levels: readonly number[]): string {
  const db = run.stack.database;
  const at = Math.floor(Date.parse(AFTER) / 1000) - 60;
  db.prepare("INSERT OR IGNORE INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', ?, 'hash-1', 'test', ?)").run(RAID_LEAD, AFTER);
  db.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('scan-1', 'dev-1', 'install-1', 1, 'guild_roster', ?, ?, 1, ?)").run(at, JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: names.length, names, levels }), AFTER);
  db.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('scan-1', 'applied', ?)").run(AFTER);
  db.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'scan-1')").run(at);

  return new Date(at * 1000).toISOString();
}

const readHistory = async (run: Opened, args: ToolArguments, now = AFTER) => Schema.decodeUnknownSync(historyReply)(await run.json("read", "raid_attendance", { scope: "history", ...args }, { now }));

const aliasOf = (item: { readonly name: string; readonly discord?: string | undefined }) => item.discord ?? item.name;

const namesOf = (reply: typeof historyReply.Type) => (reply.members ?? []).map(aliasOf);

const byName = (a: string, b: string) => a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;

function memberRow(reply: typeof historyReply.Type, name: string): typeof historyMember.Type {
  return reply.members?.find(item => aliasOf(item) === name) ?? assert.fail(`${name} is listed`);
}

const raiders = (run: Opened): string[] => run.stack.database.prepare("SELECT display_name FROM members WHERE left_at IS NULL AND rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve') ORDER BY lower(display_name), display_name, id").all().map(item => String(item["display_name"]));

const attendanceRows = (run: Opened) => JSON.stringify(run.stack.database.prepare("SELECT * FROM attendance ORDER BY raid_id, member_id").all());

test("raid_attendance history gives each raiding member's counts across dates, reserve fill-ins and an upcoming signup in one call", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const seeded = seedHistoricAttendance(run);
  const db = run.stack.database;
  const filler = memberIdByName(run, seeded.substitutes[0] ?? assert.fail("the fixture has a substitute"));

  for (const [id, startsAt] of [[4, "2026-12-09T02:00:00.000Z"], [5, "2026-12-11T02:00:00.000Z"]] as const) {
    insertRaid(run, id, startsAt, 0);
    db.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT ?, member_id, id, 'reserve', ? FROM characters WHERE member_id = ? AND is_main = 1").run(id, AFTER, filler);
    mark(run, id, filler, "present");
  }

  db.prepare("UPDATE signups SET state = 'in' WHERE raid_id = 2 AND member_id = ?").run(filler);
  const before = attendanceRows(run);

  const reply = await readHistory(run, { forRaid: 2 });
  assert.equal(reply.error, undefined);
  assert.equal(reply.matches, raiders(run).length);
  assert.deepEqual(namesOf(reply), raiders(run), "every raiding member, in name order");
  assert.deepEqual(reply.page, { offset: 0, returned: reply.matches, nextOffset: null });

  const filled = memberRow(reply, seeded.substitutes[0] ?? "");
  assert.deepEqual([filled.attended, filled.reserveFillIns, filled.missingMarks, filled.recordedAbsences, filled.signup], [3, 3, 0, 0, "in"], "three raids on three dates, all as a reserve, and the upcoming signup, in one row");
  assert.ok(filled.role !== null && filled.class !== null && filled.spec !== null && filled.character !== null, "the current main");

  const absent = memberRow(reply, seeded.absent);
  assert.deepEqual([absent.attended, absent.recordedAbsences, absent.missingMarks], [0, 1, 0], "a no show is a recorded absence with a row");
  const unmarked = memberRow(reply, seeded.unrecorded);
  assert.deepEqual([unmarked.attended, unmarked.recordedAbsences, unmarked.missingMarks], [0, 0, 1], "a confirmed signup with no row is unknown, not an absence");
  assert.equal(memberRow(reply, seeded.attended.find(name => name !== seeded.substitutes[0]) ?? "").attended >= 1, true);

  assert.deepEqual(reply.coverage, { raids: 3, withRecord: 3, withoutRecord: 0, withoutRecordRaids: [] });
  assert.equal(reply.complete, false, "a confirmed signup with no row is a gap");
  assert.match((reply.gaps ?? []).join(" "), /confirmed \(in or late\) for a raid with no attendance row for them \(missingMarks\)/u);
  assert.doesNotMatch(JSON.stringify(reply), /memberId|"pick"|"id"/u, "no id and no second copy of a pick");
  assert.equal((JSON.stringify(reply).match(/Recorded attendance only/gu) ?? []).length, 1, "the basis is said once");
  assert.equal(attendanceRows(run), before, "a read changes no record");
});

test("raid_attendance history lists more than five, then pages with a total and a next offset in a stable order", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedHistoricAttendance(run);

  for (let index = 0; index < 60; index += 1) addMember(run, `8000000000000${String(1000 + index)}`, `Zed ${String(index).padStart(2, "0")}`);
  addMember(run, "800000000000099", "Zed 00");
  const all = raiders(run);
  assert.ok(all.length > 80);

  const first = await readHistory(run, {});
  assert.equal(first.matches, all.length);
  assert.deepEqual(first.page, { offset: 0, returned: 40, nextOffset: 40 });
  assert.equal(first.complete, false, "a cut list is not complete");
  assert.match((first.gaps ?? []).join(" "), new RegExp(`This is 40 of ${all.length} matches\\. Call again with offset 40`, "u"));

  const second = await readHistory(run, { offset: 40 });
  assert.deepEqual(second.page, { offset: 40, returned: 40, nextOffset: 80 });
  const last = await readHistory(run, { offset: 80 });
  assert.equal(last.page?.nextOffset, null);
  assert.doesNotMatch((last.gaps ?? []).join(" "), /Call again with offset/u);

  assert.deepEqual([...namesOf(first), ...namesOf(second), ...namesOf(last)], all, "the pages are the whole list: nobody twice, nobody missing");
  assert.deepEqual(await readHistory(run, { offset: 40 }), second, "the same page every time, also for two members with one name");

  const past = await readHistory(run, { offset: 500 });
  assert.deepEqual([past.members, past.matches], [[], all.length]);
  assert.match((past.gaps ?? []).join(" "), /past the last match/u);

  const attendees = await readHistory(run, { minAttended: 1 });
  assert.ok((attendees.matches ?? 0) > 5 && namesOf(attendees).length === attendees.matches, "all matches show, not the first five");
});

test("raid_attendance history filters by count, role, official raids, alts and optional raids", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const seeded = seedHistoricAttendance(run);
  const db = run.stack.database;
  insertRaid(run, 20, "2026-12-12T02:00:00.000Z", 1);
  mark(run, 20, memberIdByName(run, "Osric Vale"), "present");
  const first = seeded.attended[0] ?? assert.fail("someone attended");
  mark(run, 20, memberIdByName(run, first), "present");
  const rosalind = memberIdByName(run, "Rosalind Fey");
  db.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Rosie', 'Fey', 'mage', 'frost', 'ranged', 0)").run(rosalind);
  mark(run, 1, rosalind, "late", "addon", Number(db.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 0").get(rosalind)?.["id"]));
  mark(run, 1, memberIdByName(run, "Sorrel Knox"), "excused");

  const zero = await readHistory(run, { maxAttended: 0 });
  assert.ok(namesOf(zero).every(name => !seeded.attended.includes(name) && name !== "Rosalind Fey"), "a row on an alt is attendance for the member");
  assert.ok(namesOf(zero).includes("Osric Vale"), "an optional raid never counts as attendance");
  assert.deepEqual([memberRow(zero, "Sorrel Knox").attended, memberRow(zero, "Sorrel Knox").recordedAbsences], [0, 1], "an excused row is not attendance");
  assert.equal(zero.coverage?.raids, 1);
  assert.equal(zero.scope?.raids, "official raids only");

  const expectedAttendees = [...new Set([...seeded.attended, "Rosalind Fey"])].sort(byName);
  assert.deepEqual(namesOf(await readHistory(run, { minAttended: 1 })), expectedAttendees);
  assert.deepEqual(namesOf(await readHistory(run, { minAttended: 2 })), [], "the optional raid adds no second attendance");
  assert.deepEqual(namesOf(await readHistory(run, { minAttended: 1, maxAttended: 1 })), expectedAttendees);
  assert.equal(memberRow(await readHistory(run, { minAttended: 1 }), first).attended, 1);

  const everyone = await readHistory(run, {});
  const roles = Object.fromEntries(await Promise.all((["tank", "healer", "melee", "ranged", "dps"] as const).map(async role => [role, await readHistory(run, { role })] as const)));
  assert.ok(Object.values(roles).every((reply, index) => (index === 4 || (reply.members ?? []).length > 0)));

  for (const role of ["tank", "healer", "melee", "ranged"] as const) assert.ok((roles[role]?.members ?? []).every(item => item.role === role), role);
  assert.equal(roles["dps"]?.matches, (roles["melee"]?.matches ?? 0) + (roles["ranged"]?.matches ?? 0), "dps is melee and ranged");
  assert.equal(everyone.matches, (roles["tank"]?.matches ?? 0) + (roles["healer"]?.matches ?? 0) + (roles["dps"]?.matches ?? 0));
});

test("raid_attendance history shows the upcoming signup, filters on it, and keeps a no show apart from a confirmed signup with no row", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const seeded = seedHistoricAttendance(run);
  const sign = (member: string, state: string) => run.stack.database.prepare("INSERT OR REPLACE INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT 2, member_id, id, ?, ? FROM characters WHERE member_id = ? AND is_main = 1").run(state, AFTER, memberIdByName(run, member));
  sign("Osric Vale", "reserve");
  sign("Rosalind Fey", "in");
  sign("Sorrel Knox", "tentative");

  const ranged = await readHistory(run, { role: "ranged", maxAttended: 0, forRaid: 2 });
  assert.deepEqual(ranged.members?.map(item => [item.name, item.signup]), [["Osric Vale", "reserve"], ["Rosalind Fey", "in"], ["Sorrel Knox", "tentative"], ["Vesper Lane", "none"]], "no signup row is none");
  assert.match(String(ranged.scope?.["signupRaid"]), /Hyjal/u);
  assert.deepEqual(namesOf(await readHistory(run, { role: "ranged", maxAttended: 0, forRaid: 2, signup: ["in", "late"] })), ["Rosalind Fey"], "a reserve and a tentative are not confirmed");
  assert.deepEqual(namesOf(await readHistory(run, { role: "ranged", maxAttended: 0, forRaid: 2, signup: ["reserve", "none"] })), ["Osric Vale", "Vesper Lane"]);

  const melee = await readHistory(run, { role: "melee", maxAttended: 0, forRaid: 2 });
  const noShow = memberRow(melee, seeded.absent);
  assert.deepEqual([noShow.recordedAbsences, noShow.missingMarks, noShow.signup], [1, 0, "in"], "a no show has a row");

  assert.ok((await readHistory(run, { role: "ranged" })).members?.every(item => item.signup === undefined), "without forRaid no signup state is shown");

  insertRaid(run, 30, "2026-12-30T02:00:00.000Z", 0, "cancelled");

  for (const bad of [1, 30, 999]) assert.match((await readHistory(run, { forRaid: bad })).error ?? "", /not cancelled and not over/u, `raid ${bad}`);
});

test("raid_attendance history compares instants with and without fractional seconds", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  insertRaid(run, 10, "2026-12-10T06:00:00Z", 0);
  run.stack.database.prepare("UPDATE raids SET ends_at = ? WHERE id = 10").run("2026-12-10T08:00:00Z");
  const day = { from: "2026-12-10", to: "2026-12-10" };

  assert.equal((await readHistory(run, day, "2026-12-10T05:59:59.999Z")).coverage?.raids, 0);
  assert.equal((await readHistory(run, day, "2026-12-10T06:00:00.001Z")).coverage?.raids, 1);
  assert.equal((await readHistory(run, day, "2026-12-10T07:59:59.999Z")).gaps?.some(gap => gap.includes("still running")), true);
  assert.equal((await readHistory(run, day, "2026-12-10T08:00:00.000Z")).gaps?.some(gap => gap.includes("still running")), false);
});

test("raid_attendance history counts only started raids that are not cancelled or held, inside the guild dates, both ends inclusive", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const present = (raid: number, name: string) => mark(run, raid, memberIdByName(run, name), "present");
  insertRaid(run, 10, "2026-12-10T06:00:00.000Z", 0);
  insertRaid(run, 11, "2026-12-10T05:59:59.999Z", 0);
  insertRaid(run, 12, "2026-12-11T05:59:59.999Z", 0);
  insertRaid(run, 13, "2026-12-11T06:00:00.000Z", 0);
  insertRaid(run, 14, "2026-12-10T20:00:00.000Z", 0, "cancelled");
  insertRaid(run, 15, "2026-12-10T22:00:00.000Z", 0);
  insertRaid(run, 16, "2026-12-20T02:00:00.000Z", 0);
  run.stack.database.prepare("UPDATE raids SET held_until = ? WHERE id = 15").run("2026-12-12T00:00:00.000Z");
  present(10, "Osric Vale");
  present(11, "Rosalind Fey");
  present(12, "Sorrel Knox");
  present(13, "Vesper Lane");
  present(14, "Nerys Flint");
  present(15, "Garrick Lowe");
  present(16, "Iolo Brandt");
  const attended = (reply: typeof historyReply.Type) => (reply.members ?? []).filter(item => item.attended > 0).map(item => item.name);

  const dec10 = await readHistory(run, { from: "2026-12-10", to: "2026-12-10" });
  assert.equal(dec10.coverage?.raids, 2, "midnight starts the day and the last millisecond ends it");
  assert.deepEqual(attended(dec10), ["Osric Vale", "Sorrel Knox"], "the day before and the day after are outside; cancelled, held and not started raids count for nobody");
  assert.deepEqual(attended(await readHistory(run, { from: "2026-12-09", to: "2026-12-09" })), ["Rosalind Fey"]);
  assert.deepEqual(attended(await readHistory(run, { from: "2026-12-11", to: "2026-12-11" })), ["Vesper Lane"]);
  assert.deepEqual(attended(await readHistory(run, { from: "2026-12-10", to: "2026-12-11" })), ["Osric Vale", "Sorrel Knox", "Vesper Lane"]);
  assert.deepEqual(attended(await readHistory(run, { to: "2026-12-10" })), ["Osric Vale", "Rosalind Fey", "Sorrel Knox"], "an open start reaches back to the first raid");

  const all = await readHistory(run, {});
  assert.deepEqual(attended(all), ["Osric Vale", "Rosalind Fey", "Sorrel Knox", "Vesper Lane"].sort(byName));
  assert.deepEqual(all.coverage, { raids: 5, withRecord: 4, withoutRecord: 1, withoutRecordRaids: [all.coverage?.withoutRecordRaids[0] ?? ""] });
  assert.match(all.coverage?.withoutRecordRaids[0] ?? "", /December 13/u, "the raid with no record is named by its guild date");
  assert.equal((await readHistory(run, { to: "2027-01-01" })).coverage?.raids, 5, "a late end date does not reach a raid that has not started");

  const missing = (reply: typeof historyReply.Type) => Math.max(...(reply.members ?? []).map(item => item.missingMarks));
  assert.equal(missing(all), 1, "the signups of the coming raids are not marks that are missing");
  assert.equal(missing(dec10), 0, "the confirmed signups of the 13th are outside these dates");

  for (const bad of [{ from: "2026-12-11", to: "2026-12-10" }, { from: "2026-02-30" }, { from: "10-12-2026" }]) assert.ok((await readHistory(run, bad)).error, JSON.stringify(bad));
});

test("raid_attendance history keeps unreadable rows, members with no main and unknown levels apart from no shows, and lists them all", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  addMember(run, "800000000000000011", "Aaron Social", { rank: "member" });
  addMember(run, "800000000000000012", "Abel Departed", { left: "2026-12-01T00:00:00.000Z" });
  addMember(run, "800000000000000013", "Acre Archived", { archived: true });
  addMember(run, "800000000000000014", "Adam Nospec", { spec: "" });
  addMember(run, "800000000000000015", "Aldo Odd");
  addMember(run, "800000000000000017", "Aria Trial", { rank: "trial" });
  run.stack.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, recorded_by, recorded_at) VALUES (1, '800000000000000015', NULL, 'ghost', ?, ?)").run(RAID_LEAD, AFTER);

  const reply = await readHistory(run, {});
  assert.ok(!namesOf(reply).includes("Aaron Social") && !namesOf(reply).includes("Abel Departed"), "a social member and a member who left are not raiders");
  assert.deepEqual(namesOf(reply), raiders(run));
  assert.equal(memberRow(reply, "Acre Archived").role, null, "an archived main is no main, and the member is still listed");
  assert.deepEqual([memberRow(reply, "Acre Archived").name, memberRow(reply, "Acre Archived").character], [NO_CHARACTER, null], "a member with no main shows the missing mark");
  assert.equal(memberRow(reply, "Adam Nospec").spec, null);
  assert.equal(memberRow(reply, "Aldo Odd").unreadableRows, 1);
  assert.match((reply.gaps ?? []).join(" "), /1 listed member has a row with a status this tool cannot read \(unreadableRows\), so their count is a floor/u);
  assert.equal(reply.complete, false);

  const zero = await readHistory(run, { maxAttended: 0 });
  assert.ok(!namesOf(zero).includes("Aldo Odd"), "an unreadable row could be attendance, so zero is not shown for it");
  assert.match((zero.gaps ?? []).join(" "), /1 member has a row with a status this tool cannot read, so their count may be higher\. They are left out of this list/u);
  assert.equal(zero.matches, raiders(run).length - 1);
  assert.ok(namesOf(await readHistory(run, { minAttended: 0 })).includes("Aldo Odd"), "a lower bound holds with unknown rows");

  const ranged = await readHistory(run, { role: "ranged" });
  assert.match((ranged.gaps ?? []).join(" "), /1 raiding member has no active main with a role, so a role filter cannot place them/u);
  assert.ok(!namesOf(ranged).includes("Acre Archived") && namesOf(ranged).includes("Adam Nospec"));
  assert.ok((await readHistory(run, { role: "healer" })).members?.every(item => item.role === "healer"));
  assert.ok(!namesOf(await readHistory(run, { role: "tank" })).includes("Aria Trial"));
});

test("raid_attendance history gives levels as numbers with one scan time, and an unknown level never leaves anyone out", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedHistoricAttendance(run);
  const without = await readHistory(run, { role: "ranged" });
  assert.equal(without.levelsObservedAt, null);
  assert.ok((without.members ?? []).every(item => item.level === null), "no scan, no level, and nobody is dropped");
  const observedAt = seedScan(run, ["Nerys", "Osric", "Rosalind"], [58, 0, 60]);

  const reply = await readHistory(run, { role: "ranged" });
  assert.deepEqual(namesOf(reply), namesOf(without), "a level changes nobody's place in the list");
  assert.equal(reply.levelsObservedAt, observedAt);
  assert.deepEqual([memberRow(reply, "Nerys Flint").level, memberRow(reply, "Rosalind Fey").level, memberRow(reply, "Osric Vale").level, memberRow(reply, "Fenwick Hale").level], [58, 60, null, null], "a level the game did not give, or a name the scan lacks, is unknown");
  assert.doesNotMatch(JSON.stringify(reply.members), /observedAt/u, "the time is said once, not in each row");
  assert.match(reply.basis ?? "", /null is unknown and never a reason to skip/u);
});

test("raid_attendance history has no history before the first raid, and says so", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");

  const early = await readHistory(run, { role: "ranged" }, BEFORE);
  assert.equal(early.coverage?.raids, 0);
  assert.equal(early.complete, false);
  assert.match((early.gaps ?? []).join(" "), /No started raid is in this scope/u);
  assert.ok((early.members ?? []).length > 0 && (early.members ?? []).every(item => item.attended === 0), "everyone shows zero with the gap said");
});

test("raid_attendance history picks a ranged DPS from recorded attendance on any character, never from a join date, a signup or a log", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const seeded = seedHistoricAttendance(run);
  const db = run.stack.database;
  addMember(run, "800000000000000001", "Linden Frost", { joined: "2026-12-12T18:00:00.000Z" });
  addMember(run, "800000000000000002", "Aaron Newer", { joined: "2026-12-12T19:00:00.000Z" });
  mark(run, 1, "800000000000000002", "present");
  const before = attendanceRows(run);
  const expected = [...FIXTURE_RANGED, "Linden Frost"].filter(name => !seeded.attended.includes(name)).sort(byName);

  const first = await readHistory(run, { role: "dps", maxAttended: 0 });
  assert.deepEqual(namesOf(first).filter(name => [...FIXTURE_RANGED, "Linden Frost"].includes(name)), expected, "every ranged member with no recorded attendance, in name order");
  assert.ok(!namesOf(first).includes("Aaron Newer"), "a record beats a join date that looks too late");
  assert.ok(!namesOf(first).some(name => seeded.attended.includes(name)), "recorded attendance excludes, also a substitute and a late or left early row");
  assert.deepEqual(await readHistory(run, { role: "dps", maxAttended: 0 }), first, "the same question gives the same answer");
  assert.doesNotMatch(JSON.stringify(first), /joined_at|2026-12-12T1[89]/u, "a join date is not part of the answer");
  assert.match(first.basis ?? "", /not proof of who raided or never raided/u);
  assert.equal(memberRow(first, seeded.unrecorded).missingMarks, 1, "a confirmed signup with no row stays visible");

  db.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, 'AbCdEfGh12', 'manual', ?, ?)").run(RAID_LEAD, AFTER);
  assert.deepEqual(await readHistory(run, { role: "dps", maxAttended: 0 }), first, "a linked log changes nothing");

  insertRaid(run, 4, "2026-12-10T02:00:00.000Z", 0);
  const older = await readHistory(run, { role: "dps", maxAttended: 0 });
  assert.deepEqual(namesOf(older), namesOf(first), "a raid with no record adds nobody");
  assert.deepEqual([older.coverage?.raids, older.coverage?.withoutRecord, older.coverage?.withoutRecordRaids.length], [2, 1, 1]);
  assert.match((older.gaps ?? []).join(" "), /1 raid has no attendance record, of 2\. Counts are low for anyone who attended it/u);
  assert.equal(attendanceRows(run), before, "a read changes no record");
});

test("raid_attendance names confirmed signups with no record apart from absences, and lists all 22 who raided a main raid with substitutes", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const db = run.stack.database;
  insertRaid(run, 5, "2026-12-10T02:00:00.000Z", 0);
  insertRaid(run, 6, "2026-12-10T03:30:00.000Z", 1);
  db.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT 5, member_id, id, 'in', ? FROM characters WHERE is_main = 1 AND member_id <= '7010000000000000020'").run(AFTER);
  const everyone = db.prepare("SELECT id FROM members WHERE id LIKE '7010%' ORDER BY id").all().map(row => String(row["id"]));
  assert.equal(everyone.length, 22);

  for (const member of everyone) mark(run, 5, member, "present");
  const full = await askAttendance(run, { date: "2026-12-09" });
  assert.equal(full.raid?.id, 5, "the main raid wins over the optional raid of that day");
  assert.deepEqual(full.otherRaidsThatDay?.map(item => item.id), [6]);
  assert.equal(full.attendedCount, 22, "22 attended with 20 signed in");
  assert.equal(full.attended?.length, 22);
  assert.deepEqual((full.attended ?? []).filter(row => row.signup === "none").map(row => row.name).sort(), ["Ulric Dale", "Vesper Lane"], "the two substitutes are named");
  assert.equal(full.complete, true);

  const dropped = memberIdByName(run, "Elowen Reed");
  const absentee = memberIdByName(run, "Dorian Pike");
  db.prepare("DELETE FROM attendance WHERE raid_id = 5 AND member_id IN (?, ?)").run(dropped, absentee);
  mark(run, 5, absentee, "no_show");
  const observedAt = seedScan(run, ["Elowen"], [60]);
  const gap = await askAttendance(run, { raid: 5 });
  assert.equal(gap.attendedCount, 20);
  assert.deepEqual(gap.confirmedNoRecord?.map(row => [row.name, row.signup]), [["Elowen Reed", "in"]], "a confirmed signup with no row is its own list");
  assert.equal(gap.confirmedNoRecord?.[0]?.level, 60);
  assert.equal(gap.levelsObservedAt, observedAt, "one scan time for every level, not one per row");
  assert.deepEqual(gap.notAttended?.map(row => [row.name, row.status]), [["Dorian Pike", "no_show"]], "a recorded absence is another list");
  assert.ok(![...(gap.attended ?? []), ...(gap.notAttended ?? [])].some(row => row.name === "Elowen Reed"), "no row, no claim either way");
  assert.equal(gap.complete, false);
  assert.match((gap.gaps ?? []).join(" "), /1 confirmed signup has no attendance row/u);
  assert.equal(gap.attended?.find(row => row.name === "Elowen Reed"), undefined);
  assert.equal(gap.attended?.every(row => row.level === null), true, "the scan has no level for the others, and they are all listed");
  assert.doesNotMatch(JSON.stringify(gap.attended), /observedAt/u, "no repeated timestamp inside a row");
});

test("raid_attendance history refuses mixed or bad arguments, and is for the Raid Lead or GM in the officers channel or a direct message only", async t => {
  const lead = open(RAID_LEAD);
  const tankLead = open(TANK_LEAD, lead.stack);
  const gm = open(GM, lead.stack);
  t.after(() => lead.stack.close());
  lead.stack.setRaids("base");

  assert.match((await readHistory(tankLead, {})).error ?? "", /Raid Lead or the GM/u);
  assert.equal((await readHistory(gm, { role: "tank" })).error, undefined);

  const bad: readonly ToolArguments[] = [
    { scope: "history", raid: 1 }, { scope: "history", date: "2026-12-13" }, { raid: 1, role: "ranged" }, { scope: "history", officialOnly: true }, { date: "2026-12-13", maxAttended: 0 },
    { scope: "history", signup: ["in"] }, { scope: "history", role: "bard" }, { scope: "other" }, { scope: "history", signup: [], forRaid: 2 }, { scope: "history", forRaid: 0 }, { scope: "history", extra: 1 },
    { scope: "history", minAttended: 3, maxAttended: 1 }, { scope: "history", minAttended: -1 }, { scope: "history", offset: -1 }, { find: "no_record" }, {},
  ];

  for (const args of bad) assert.ok((await lead.json("read", "raid_attendance", args, { now: AFTER })).error, JSON.stringify(args));

  const text = attendanceChannel(lead, { scope: "history", role: "ranged" });

  assert.ok(Schema.decodeUnknownSync(historyReply)(JSON.parse(await text(RAID_LEAD, fixtureId("channel.officers-chat")))).members, "the officers channel gets names");

  for (const place of [fixtureId("channel.general"), undefined]) {
    const refused = Schema.decodeUnknownSync(historyReply)(JSON.parse(await text(RAID_LEAD, place)));
    assert.match(refused.error ?? "", /officers channel or a direct message/u);
    assert.equal(refused.members, undefined, "no name leaves a public channel");
  }

  lead.stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(AFTER, RAID_LEAD);
  assert.match(Schema.decodeUnknownSync(historyReply)(JSON.parse(await text(RAID_LEAD, fixtureId("channel.officers-chat")))).error ?? "", /current officers/u);
});

test("raid_roster shows an officer the observed level and its time, and a member the roster as before", async t => {
  const officer = open(RAID_LEAD);
  const member = open(MEMBER, officer.stack);
  t.after(() => officer.stack.close());
  officer.stack.setRaids("base");
  const observedAt = seedScan(officer, ["Dorian"], [60]);
  const reply = Schema.Struct({ members: Schema.Array(looseStruct({ name: Schema.String })), levelsObservedAt: Schema.optional(Schema.NullOr(Schema.String)) });
  const ask = async (who: Opened) => Schema.decodeUnknownSync(reply)(JSON.parse((await who.call("read", "raid_roster", { raid: 1 }, { now: AFTER })).text));
  const seen = await ask(officer);
  assert.equal(seen.levelsObservedAt, observedAt);
  assert.equal(seen.members.find(row => row.name === "Dorian Pike")?.["level"], 60);
  assert.equal(seen.members.find(row => row.name === "Elowen Reed")?.["level"], null, "unknown, and still listed");
  const publicTool = (effectTools(officer.stack.env, plannerTools(officer.stack.env, { transport: unreadDiscord, requesterId: RAID_LEAD, channelId: fixtureId("channel.general"), now: AFTER }))).find(item => item.definition.function.name === "raid_roster");
  assert.ok(publicTool);
  const shared = Schema.decodeUnknownSync(reply)(JSON.parse(await runPure(publicTool.run(JSON.stringify({ raid: 1 })))));
  assert.equal(shared.levelsObservedAt, undefined);
  assert.ok(shared.members.every(row => !("level" in row)), "a public answer keeps scan levels private");
  const publicRoster = await ask(member);
  assert.equal(publicRoster.levelsObservedAt, undefined);
  assert.ok(publicRoster.members.every(row => !("level" in row)), "a member sees no level");
});

test("a corrected main name leads signups, attendance and history, and the old Discord alias stays a labeled field", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const alias = seedHistoricAttendance(run).attended[0] ?? assert.fail("expected a signed attendee");
  const before = attendanceRows(run);
  run.stack.database.prepare("UPDATE characters SET first_name = 'Willow', last_name = 'Brook ' WHERE member_id = ? AND is_main = 1").run(memberIdByName(run, alias));

  const rows = Schema.Array(Schema.Struct({ name: Schema.String, character: Schema.NullOr(Schema.String), discord: Schema.optional(Schema.String) }));
  const roster = await run.json("read", "raid_roster", { raid: 1 }, { now: AFTER });
  const record = await run.json("read", "raid_attendance", { raid: 1 }, { now: AFTER });
  const history = await readHistory(run, {});

  for (const list of [roster.members, record.attended, history.members]) {
    const found = Schema.decodeUnknownSync(rows)(list).filter(row => row.discord === alias);
    assert.deepEqual(found, [{ name: "Willow Brook", character: "Willow Brook", discord: alias }]);
    assert.ok(!Schema.decodeUnknownSync(rows)(list).some(row => row.name === alias), "the alias is no primary name");
  }

  assert.equal(attendanceRows(run), before);
});

test("a member with no linked character shows the missing mark as the name and keeps the alias as discord", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const alias = seedHistoricAttendance(run).attended[0] ?? assert.fail("expected a signed attendee");
  run.stack.database.prepare("UPDATE characters SET archived_at = ? WHERE member_id = ? AND is_main = 1").run(AFTER, memberIdByName(run, alias));
  const row = Schema.Struct({ name: Schema.String, character: Schema.NullOr(Schema.String), discord: Schema.optional(Schema.String) });
  const history = await readHistory(run, {});
  const found = Schema.decodeUnknownSync(Schema.Array(row))(history.members).filter(item => item.discord === alias);

  assert.deepEqual(found, [{ name: NO_CHARACTER, character: null, discord: alias }]);
});

test("a roster proposal and the attendance reply name the linked character, not the Discord alias", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const db = run.stack.database;
  const alias = String(db.prepare("SELECT display_name FROM members WHERE id = ?").get(OTHER)?.["display_name"]);
  db.prepare("UPDATE characters SET first_name = 'Willow', last_name = 'Brook' WHERE member_id = ? AND is_main = 1").run(OTHER);

  const posted = () => db.prepare("SELECT payload FROM jobs WHERE id LIKE 'raid-command:%'").all().map(row => String(row["payload"])).join("\n");

  assert.equal((await run.json("write", "draft_raid", { action: "roster" }, { callId: "names-draft" })).outcome, "drafted");
  assert.match(posted(), /Willow Brook/u);
  assert.ok(!posted().includes(alias), "no post names the Discord alias");

  const recorded = Schema.Struct({ attendance: Schema.Array(Schema.Struct({ name: Schema.String, discord: Schema.optional(Schema.String) })) });
  const reply = Schema.decodeUnknownSync(recorded)(JSON.parse((await run.call("write", "record_attendance", { raid: 1, memberId: OTHER, status: "late", minutes: 20 }, { now: DURING })).text));
  assert.deepEqual(reply.attendance.filter(row => row.discord === alias), [{ name: "Willow Brook", discord: alias }]);
});

async function readPending(run: Opened, requester: string, raid = 1, channelId: string | null = run.stack.env.DISCORD_OFFICERS_CHANNEL_ID ?? null) {
  const tool = (effectTools(run.stack.env, plannerTools(run.stack.env, channelId === null ? { transport: unreadDiscord, requesterId: requester, now: BEFORE } : { transport: unreadDiscord, requesterId: requester, now: BEFORE, channelId }))).find(item => item.definition.function.name === "raid_roster") ?? assert.fail("no raid_roster");

  const roster = looseStruct({ members: Schema.optional(Schema.Array(looseStruct({ name: Schema.String, state: Schema.String }))), pendingProposal: Schema.optional(looseStruct({
    id: Schema.String, expiresAt: Schema.String, list: Schema.String,
    seats: Schema.Array(looseStruct({ name: Schema.String, memberId: Schema.String, characterId: Schema.Finite, seat: Schema.String, role: Schema.String, source: Schema.String })),
  })) });

  return Schema.decodeUnknownSync(roster)(JSON.parse(await runPure(tool.run(JSON.stringify({ raid })))));
}

const proposalRows = (run: Opened, like = "%") => run.stack.database.prepare("SELECT p.member_id, p.character_id, p.role, p.seat_kind, p.seat_order, p.expected_state, r.id AS proposal, r.status FROM raid_roster_proposal_members p JOIN raid_roster_proposals r ON r.id = p.proposal_id WHERE r.status = 'draft' AND p.member_id LIKE ? ORDER BY p.seat_kind, p.role, p.seat_order, p.member_id").all(like);

test("raid_roster shows the pending proposal to a serving officer in private only, apart from the signups", async t => {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  assert.equal((await readPending(run, RAID_LEAD)).pendingProposal, undefined, "no draft, no pending proposal");
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");

  const seen = await readPending(run, RAID_LEAD);
  const pending = seen.pendingProposal ?? assert.fail("the officer reads the draft");

  assert.equal(pending.id, String(run.stack.database.prepare("SELECT id FROM raid_roster_proposals WHERE status = 'draft'").get()?.["id"]));
  assert.equal(pending.expiresAt, String(run.stack.database.prepare("SELECT expires_at FROM raid_roster_proposals WHERE status = 'draft'").get()?.["expires_at"]));
  assert.equal(pending.list, "signups and crew defaults");
  assert.equal(pending.seats.length, 18);
  assert.deepEqual(pending.seats.find(seat => seat.name === "Aldwyn Marsh"), { ...pending.seats.find(seat => seat.name === "Aldwyn Marsh"), seat: "main", role: "tank", source: "default", memberId: "7010000000000000001", characterId: 1 });
  assert.equal(pending.seats.find(seat => seat.name === "Cassia Thorn")?.source, "signup");
  assert.equal(seen.members?.length, 14, "the signups stay as they were, apart from the draft");
  assert.ok(seen.members?.every(member => member.state === "in"));

  assert.equal((await readPending(run, MEMBER, 1, run.stack.env.DISCORD_OFFICERS_CHANNEL_ID)).pendingProposal, undefined, "a member never reads the draft");
  assert.equal((await readPending(run, RAID_LEAD, 1, "300000000000000999")).pendingProposal, undefined, "no draft in a channel that members read");
  assert.equal((await readPending(run, RAID_LEAD, 1, null)).pendingProposal, undefined, "no draft with no channel");
  run.stack.database.exec("UPDATE raid_roster_proposals SET expires_at = '2026-11-09T17:00:00.000Z'");
  assert.equal((await readPending(run, RAID_LEAD)).pendingProposal, undefined, "a draft that ran out is not pending");
});

function openRoster(t: TestContext) {
  const run = open(RAID_LEAD);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");

  return run;
}

async function draftRoster(run: Opened) {
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");

  return (await readPending(run, RAID_LEAD)).pendingProposal ?? assert.fail("a draft is pending");
}

test("an officer changes one seat role of the pending proposal and every other seat stays", async t => {
  const run = openRoster(t);
  const { database } = run.stack;
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");
  const before = await readPending(run, RAID_LEAD);
  const pending = before.pendingProposal ?? assert.fail("a draft is pending");
  const keep = pending.seats.filter(seat => seat.name !== "Hesper Quill").map(seat => [seat.memberId, seat.characterId, seat.seat, seat.role].join(":")).sort();
  const edit = { action: "roster", raid: 1, edit: { proposal: pending.id, change: "role", character: "hesper  quill", role: "ranged" } } as const;

  assert.equal((await run.json("write", "draft_raid", edit, { callId: "edit-1" })).outcome, "drafted");
  const after = (await readPending(run, RAID_LEAD)).pendingProposal ?? assert.fail("the edited draft is pending");

  assert.notEqual(after.id, pending.id, "the old card is retired");
  assert.equal(after.list, "officer list");
  assert.equal(after.seats.length, pending.seats.length);
  assert.equal(after.seats.find(seat => seat.name === "Hesper Quill")?.role, "ranged");
  assert.deepEqual(after.seats.filter(seat => seat.name !== "Hesper Quill").map(seat => [seat.memberId, seat.characterId, seat.seat, seat.role].join(":")).sort(), keep, "no other seat changed");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals WHERE status = 'draft'").get()?.["n"], 1);
  assert.equal(database.prepare("SELECT status FROM raid_roster_proposals WHERE id = ?").get(pending.id)?.["status"], "superseded");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = 1").get()?.["n"], 14, "a draft writes no signup");
  assert.equal(database.prepare("SELECT role FROM characters WHERE id = 8").get()?.["role"], "healer", "the character keeps its usual role");
  assert.match(String(proposalRows(run, "7010000000000000008")[0]?.["expected_state"]), /^named:in./u, "the signup it expects is kept, with the mark of a role given for this raid");
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 2, "the edit posts one new card");

  assert.equal((await run.json("write", "draft_raid", edit, { callId: "edit-1" })).outcome, "drafted", "a repeat of the call");
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 2, "adds no card");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 2);

  const refusals = [
    [{ ...edit.edit, proposal: pending.id }, /not the current|current proposal/u],
    [{ ...edit.edit, proposal: after.id, character: "Hesper" }, /no seat/u],
    [{ ...edit.edit, proposal: after.id, character: "Nobody Atall" }, /no seat/u],
    [{ ...edit.edit, proposal: after.id, role: "ranged" }, /already has that role/u],
  ] as const;

  for (const [change, reason] of refusals) assert.match((await run.json("write", "draft_raid", { action: "roster", raid: 1, edit: change })).error ?? "", reason, JSON.stringify(change));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 2, "a refusal changes nothing");
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 2);

  const confirm = String(database.prepare("SELECT json_extract(payload, '$.message.components[0].components[1].custom_id') AS id FROM jobs WHERE id LIKE 'raid-command:roster-proposal:%' ORDER BY rowid DESC LIMIT 1").get()?.["id"]);

  const press = (actorId: string) => pressRoster(run, actorId, confirm, `press-${actorId}`);

  assert.match(await press(MEMBER), /Only current officers/u);
  assert.match(await press(TANK_LEAD), /^Roster confirmed/u);
  assert.equal(database.prepare("SELECT p.role FROM raid_roster_proposal_members p JOIN raid_roster_proposals r ON r.id = p.proposal_id WHERE r.status = 'confirmed' AND p.member_id = '7010000000000000008'").get()?.["role"], "ranged");
});

test("an officer adds one reserve to the pending proposal, with no guessed name and the counting rules kept", async t => {
  const run = openRoster(t);
  const { database } = run.stack;
  const pending = await draftRoster(run);
  const add = (character: string, role = "", proposal = pending.id) => run.json("write", "draft_raid", { action: "roster", raid: 1, edit: role === "" ? { proposal, change: "add_reserve", character } : { proposal, change: "add_reserve", character, role } });

  assert.match((await add("Rosalind")).error ?? "", /No active character/u, "a partial name is not matched");
  assert.match((await add("Hesper Quill")).error ?? "", /already has a seat/u);
  assert.match((await add("Hesper Quill's alt")).error ?? "", /No active character/u);
  assert.match((await add("Rosalind Fey", "healer", "rp1wrong")).error ?? "", /current proposal/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 1, "a refusal changes nothing");

  assert.equal((await add("Rosalind Fey")).outcome, "drafted");
  const after = (await readPending(run, RAID_LEAD)).pendingProposal ?? assert.fail("the edited draft is pending");
  const fey = after.seats.find(seat => seat.name === "Rosalind Fey");

  assert.deepEqual([fey?.seat, fey?.role, fey?.source], ["reserve", "ranged", "default"]);
  assert.equal(after.seats.length, pending.seats.length + 1);
  assert.equal(after.seats.filter(seat => seat.seat === "main").length, 18, "the main seats are the same");
  assert.deepEqual(after.seats.filter(seat => seat.name !== "Rosalind Fey").map(seat => [seat.memberId, seat.seat, seat.role].join(":")).sort(), pending.seats.map(seat => [seat.memberId, seat.seat, seat.role].join(":")).sort());

  assert.equal((await add("Sorrel Knox", "healer", after.id)).outcome, "drafted");
  const healer = (await readPending(run, RAID_LEAD)).pendingProposal?.seats.find(seat => seat.name === "Sorrel Knox");

  assert.deepEqual([healer?.seat, healer?.role], ["reserve", "healer"], "a reserve may take another role for this raid");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = 1").get()?.["n"], 14);
});

test("a proposal edit keeps the signup rules: away, signed out, optional raids and the main seat limit", async t => {
  const run = openRoster(t);
  const { database } = run.stack;
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");
  const first = (await readPending(run, RAID_LEAD)).pendingProposal ?? assert.fail("a draft is pending");
  const add = async (character: string) => run.json("write", "draft_raid", { action: "roster", raid: 1, edit: { proposal: ((await readPending(run, RAID_LEAD)).pendingProposal ?? first).id, change: "add_reserve", character } });

  database.exec("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('7010000000000000019', '2026-12-13', '2026-12-13', '2026-11-09T17:00:00.000Z')");
  assert.match((await add("Sorrel Knox")).error ?? "", /away/u);
  database.exec("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, '7010000000000000018', 18, 'out', '2026-11-09T17:00:00.000Z')");
  assert.match((await add("Rosalind Fey")).error ?? "", /signed out/u);
  database.exec("UPDATE members SET rank = 'member' WHERE id = '7010000000000000022'");
  assert.match((await add("Vesper Lane")).error ?? "", /not on a raid rank/u);
  assert.equal((await readPending(run, RAID_LEAD)).pendingProposal?.id, first.id, "every refusal left the draft as it was");

  database.exec("DELETE FROM signups WHERE member_id = '7010000000000000018'");
  database.exec("UPDATE raids SET size = 17 WHERE id = 1");
  assert.match((await add("Tamsin Wick")).error ?? "", /18 main seats do not fit a raid of 17/u, "an edit never seats more mains than the raid has");
  assert.equal((await readPending(run, RAID_LEAD)).pendingProposal?.id, first.id);
  database.exec("UPDATE raids SET size = 18 WHERE id = 1");
  assert.equal((await add("Tamsin Wick")).outcome, "drafted", "a reserve seat is not a main seat");
});

test("an edit of a proposal for an optional raid seats only members who signed up", async t => {
  const run = openRoster(t);
  const { database } = run.stack;
  database.exec("UPDATE raids SET is_optional = 1 WHERE id = 1");
  const pending = await draftRoster(run);

  assert.equal(pending.seats.length, 14, "only the signups are seated");
  assert.match((await run.json("write", "draft_raid", { action: "roster", raid: 1, edit: { proposal: pending.id, change: "add_reserve", character: "Tamsin Wick" } })).error ?? "", /not signed up for this optional raid/u);
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1, edit: { proposal: pending.id, change: "role", character: "Hesper Quill", role: "ranged" } })).outcome, "drafted");
  const after = (await readPending(run, RAID_LEAD)).pendingProposal ?? assert.fail("the edited draft is pending");

  assert.equal(after.seats.length, 14);
  assert.equal(after.seats.find(seat => seat.name === "Hesper Quill")?.source, "signup", "the seat still follows the signup");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM signups WHERE raid_id = 1").get()?.["n"], 14);
});

test("an edit of a default draft refuses when it would drop a reserve signup that has no seat", async t => {
  const run = openRoster(t);
  const { database } = run.stack;
  const pending = await draftRoster(run);

  database.exec("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, '7010000000000000018', 18, 'tentative', '2026-11-09T17:00:00.000Z')");
  database.exec("INSERT INTO absences (member_id, from_date, to_date, created_at) VALUES ('7010000000000000018', '2026-12-13', '2026-12-13', '2026-11-09T17:00:00.000Z')");
  database.exec("UPDATE raid_roster_proposals SET created_at = '2026-11-09T17:30:00.000Z'");
  const edit = { action: "roster", raid: 1, edit: { proposal: pending.id, change: "role", character: "Hesper Quill", role: "ranged" } } as const;

  assert.match((await run.json("write", "draft_raid", edit)).error ?? "", /Rosalind Fey/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"], 1);
});

test("the roster tool takes an edit or a list of seats, never both, and an edit needs a raid", async t => {
  const run = openRoster(t);
  const pending = await draftRoster(run);
  const edit = { proposal: pending.id, change: "add_reserve", character: "Rosalind Fey" };

  for (const bad of [{ action: "roster", edit }, { action: "roster", raid: 1, edit, seats: [{ character: "Rosalind Fey" }] }, { action: "roster", raid: 1, edit: { ...edit, change: "swap" } }, { action: "roster", raid: 1, edit: { ...edit, change: "role" } }, { action: "roster", raid: 1, edit: { ...edit, extra: 1 } }]) {
    assert.ok((await run.json("write", "draft_raid", bad)).error, JSON.stringify(bad));
  }

  assert.equal(Number(run.stack.database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals").get()?.["n"]), 1);
  assert.equal((await readPending(run, RAID_LEAD)).pendingProposal?.id, pending.id);
});

test("a roster draft needs a raid ID when two raids start together", async t => {
  const run = open(RAID_LEAD);
  const { database } = run.stack;

  t.after(() => run.stack.close());
  run.stack.setRaids("one_raid");
  database.exec("INSERT INTO raids(id, title, instance, size, starts_at, ends_at, status) SELECT 99, 'Small run', instance, 10, starts_at, ends_at, 'planned' FROM raids WHERE id = 1");
  assert.match((await run.json("write", "draft_raid", { action: "roster" })).error ?? "", /Several raids/u);
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 0);
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 1 })).outcome, "drafted");
  assert.equal(database.prepare("SELECT raid_id FROM raid_roster_proposals").get()?.["raid_id"], 1);
});

test("a held ten-player officer list can change one melee to tank with no signups beside a larger raid", async t => {
  const run = open(RAID_LEAD);
  const { database } = run.stack;

  t.after(() => run.stack.close());
  run.stack.setRaids("one_raid");
  database.exec("INSERT INTO raids(id, title, instance, size, starts_at, ends_at, status, held_until) SELECT 99, 'Amber Tower', instance, 10, starts_at, ends_at, 'planned', starts_at FROM raids WHERE id = 1");

  const roleAt = (index: number) => {
    if (index === 0) return "tank";

    if (index < 3) return "healer";

    return index < 7 ? "melee" : "ranged";
  };

  const seats = database.prepare(`SELECT first_name || ' ' || last_name AS character FROM characters
    JOIN signups ON characters.id = signups.character_id WHERE raid_id = 1 AND state = 'in' ORDER BY characters.id LIMIT 10`).all()
    .map((row, index) => ({ character: String(row["character"]), role: roleAt(index) }));

  assert.equal(seats.length, 10);
  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 99, seats })).outcome, "drafted");
  const before = await readPending(run, RAID_LEAD, 99);
  const proposal = before.pendingProposal ?? assert.fail("missing proposal");

  assert.deepEqual(before.members, []);
  const edit = { proposal: proposal.id, change: "role", character: seats[3]?.character ?? assert.fail("missing melee"), role: "tank" };

  assert.equal((await run.json("write", "draft_raid", { action: "roster", raid: 99, edit })).outcome, "drafted");
  const after = (await readPending(run, RAID_LEAD, 99)).pendingProposal ?? assert.fail("missing revision");

  assert.deepEqual(after.seats.map(s => s.memberId).sort(), proposal.seats.map(s => s.memberId).sort());
  assert.deepEqual(["tank", "healer", "melee", "ranged"].map(role => after.seats.filter(s => s.role === role).length), [2, 2, 3, 3]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_roster_proposals WHERE raid_id = 1").get()?.["n"], 0);
});

test("a retry after a changed signup cannot rebuild the draft or send a second card", async t => {
  const run = openRoster(t);
  const { database } = run.stack;
  await run.json("write", "draft_raid", { action: "roster", raid: 1 });
  const first = (await readPending(run, RAID_LEAD)).pendingProposal ?? assert.fail("missing proposal");
  const retry = () => run.json("write", "draft_raid", { action: "roster", raid: 1, edit: { proposal: first.id, change: "role", character: "Hesper Quill", role: "tank" } }, { callId: "same-edit" });

  assert.equal((await retry()).outcome, "drafted");
  const edited = (await readPending(run, RAID_LEAD)).pendingProposal;

  database.exec("UPDATE signups SET state = 'out' WHERE raid_id = 1 AND character_id = 8");
  assert.match((await retry()).error ?? "", /signed out|changed/u);
  assert.deepEqual((await readPending(run, RAID_LEAD)).pendingProposal, edited);
  assert.equal(jobCount(run, "raid-command:roster-proposal:%"), 2);
});

for (const state of ["reserve", "tentative"]) {
  test(`an optional raid can seat a new ${state} signup as reserve without dropping another signup`, async t => {
    const run = open(RAID_LEAD);
    const { database } = run.stack;

    t.after(() => run.stack.close());
    run.stack.setRaids("base");
    database.exec("UPDATE raids SET is_optional = 1 WHERE id = 1");
    await run.json("write", "draft_raid", { action: "roster", raid: 1 });
    const first = (await readPending(run, RAID_LEAD)).pendingProposal ?? assert.fail("missing proposal");
    const add = () => run.json("write", "draft_raid", { action: "roster", raid: 1, edit: { proposal: first.id, change: "add_reserve", character: "rosalind  fey" } });

    database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) SELECT 1, member_id, id, ?, ? FROM characters WHERE id IN (18, 19)").run(state, BEFORE);
    assert.match((await add()).error ?? "", /Sorrel Knox/u);
    database.exec("DELETE FROM signups WHERE raid_id = 1 AND character_id = 19");
    assert.equal((await add()).outcome, "drafted");
    assert.equal((await readPending(run, RAID_LEAD)).pendingProposal?.seats.find(s => s.characterId === 18)?.seat, "reserve");
  });
}

test("set_raid_groups enforces the 5-player group limit, skips ineligible signups, rejects duplicates, and enforces authorization", async t => {
  const run = open(RAID_LEAD);
  const tankLead = open(TANK_LEAD, run.stack);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  const { database } = run.stack;
  const members = database.prepare("SELECT member_id FROM signups WHERE raid_id = 1 AND state IN ('in', 'late') ORDER BY member_id LIMIT 7").all().map(row => String(row["member_id"]));
  assert.equal(members.length, 7);
  const [m0, m1, m2, m3, m4, m5, m6] = members;
  assert.ok(m0 && m1 && m2 && m3 && m4 && m5 && m6);
  const groupOf = (id: string) => database.prepare("SELECT raid_group FROM signups WHERE raid_id = 1 AND member_id = ?").get(id)?.["raid_group"];

  const fillFive = await run.json("write", "set_raid_groups", {
    raid: 1,
    assignments: [m0, m1, m2, m3, m4].map(memberId => ({ memberId, group: 2 })),
  });

  assert.equal(fillFive.outcome, "saved");

  const sixth = await run.json("write", "set_raid_groups", {
    raid: 1,
    assignments: [{ memberId: m5, group: 2 }],
  });

  assert.equal(sixth.error, "Group 2 would have 6 players. A group holds 5. Nothing changed.");
  assert.equal(groupOf(m5), null);

  const sixAtOnce = await run.json("write", "set_raid_groups", {
    raid: 1,
    assignments: [m0, m1, m2, m3, m4, m5].map(memberId => ({ memberId, group: 3 })),
  });

  assert.equal(sixAtOnce.error, "Group 3 would have 6 players. A group holds 5. Nothing changed.");
  assert.equal(groupOf(m0), 2);
  assert.equal(groupOf(m5), null);

  database.prepare("UPDATE signups SET state = 'out' WHERE raid_id = 1 AND member_id = ?").run(m6);

  const mixedSkipped = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, updated: Schema.Finite, skipped: Schema.Array(Schema.String) }))(
    JSON.parse((await run.call("write", "set_raid_groups", {
      raid: 1,
      assignments: [{ memberId: m5, group: 4 }, { memberId: m6, group: 4 }],
    })).text),
  );

  assert.equal(mixedSkipped.outcome, "saved");
  assert.equal(mixedSkipped.updated, 1);
  assert.deepEqual(mixedSkipped.skipped, [m6]);
  assert.equal(groupOf(m5), 4);
  assert.equal(groupOf(m6), null);

  assert.ok((await run.json("write", "set_raid_groups", {
    raid: 1,
    assignments: [{ memberId: m5, group: 5 }, { memberId: m5, group: 6 }],
  })).error);
  assert.equal(groupOf(m5), 4);

  assert.match((await tankLead.json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: m5, group: 1 }] })).error ?? "", /Raid Lead/u);
  assert.ok((await open(MEMBER, run.stack).json("write", "set_raid_groups", { raid: 1, assignments: [{ memberId: m5, group: 1 }] })).error);
  assert.equal(groupOf(m5), 4);
});

test("raid_plan single-boss and overview hide withdrawn duties while keeping boss plans visible", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  run.stack.setRaids("base");
  seedPlan(run);

  run.stack.database.prepare("UPDATE signups SET state = 'out' WHERE raid_id = 1 AND member_id = ?").run(MEMBER);

  const boss = Schema.decodeUnknownSync(looseStruct({ yourAssignment: Schema.NullOr(Schema.String), markedReady: Schema.Boolean, thread: Schema.String }))(
    JSON.parse((await run.call("read", "raid_plan", { raid: 1, boss: "Anetheron" })).text),
  );

  assert.equal(boss.yourAssignment, null);
  assert.equal(boss.markedReady, false);
  assert.match(boss.thread, /900000000000000001$/u);
  assert.equal(JSON.parse((await run.call("read", "raid_plan", { boss: "Anetheron" })).text).plan, null);

  const whole = Schema.decodeUnknownSync(looseStruct({ bossesWithPlans: Schema.Array(Schema.String), yourAssignments: Schema.Array(looseStruct({ boss: Schema.String })) }))(
    JSON.parse((await run.call("read", "raid_plan", {})).text),
  );

  assert.deepEqual(whole.bossesWithPlans, ["Anetheron"]);
  assert.deepEqual(whole.yourAssignments, []);
});

test("loot_item treats quality 5 and 6 items as prized and routes them to the prized ledger", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  const { database } = run.stack;

  database.prepare("INSERT INTO qm_seasons (name, status, seed, started_by, started_at) VALUES ('Season 1', 'open', 'seed', ?, ?)").run(GM, BEFORE);
  database.prepare(`INSERT INTO qm_items (item_id, name, quality, status, first_seen_at) VALUES
    (5001, 'Thunderfury', 5, 'unreviewed', ?),
    (6001, 'Atiesh Staff', 6, 'ordinary', ?),
    (4001, 'Plain Helm', 4, 'ordinary', ?),
    (4002, 'Listed Crown', 4, 'prized', ?),
    (4003, 'Mystery Ring', NULL, 'ordinary', ?)`).run(BEFORE, BEFORE, BEFORE, BEFORE, BEFORE);
  database.prepare("INSERT INTO qm_items (item_id, name, quality, status, first_seen_at) VALUES (NULL, 'Name Only Prized', NULL, 'prized', ?)").run(BEFORE);

  const check = async (item: string) => {
    const parsed = Schema.decodeUnknownSync(looseStruct({
      prized: Schema.Boolean,
      ifYouClaimNeed: Schema.NullOr(looseStruct({ ledger: Schema.String })),
    }))(await run.json("read", "loot_item", { item }));

    return { prized: parsed.prized, ledger: parsed.ifYouClaimNeed?.ledger ?? null };
  };

  assert.deepEqual(await check("Thunderfury"), { prized: true, ledger: "prized" });
  assert.deepEqual(await check("Atiesh Staff"), { prized: true, ledger: "prized" });
  assert.deepEqual(await check("Plain Helm"), { prized: false, ledger: "ordinary" });
  assert.deepEqual(await check("Listed Crown"), { prized: true, ledger: "prized" });
  assert.deepEqual(await check("Name Only Prized"), { prized: true, ledger: "prized" });
  assert.deepEqual(await check("Mystery Ring"), { prized: false, ledger: "ordinary" });
  assert.deepEqual(await check("Unknown Drop"), { prized: false, ledger: "ordinary" });
});

test("guild loot_history distinguishes filtered empty searches from empty windows and handles wildcards and drops", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  const { database } = run.stack;

  const readGuild = async (input: { readonly query?: string; readonly days?: number; readonly limit?: number }) =>
    Schema.decodeUnknownSync(looseStruct({
      awards: Schema.Array(Schema.Unknown),
      drops: Schema.Array(Schema.Unknown),
      note: Schema.optional(Schema.String),
    }))(await run.json("read", "loot_history", { scope: "guild", ...input }, { now: AFTER }));

  const emptyWindow = await readGuild({});
  assert.equal(emptyWindow.note, "No loot was awarded in this window.");

  const emptyQuery = await readGuild({ query: "   " });
  assert.equal(emptyQuery.note, "No loot was awarded in this window.");

  const characterId = Number(database.prepare("SELECT id FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER)?.["id"]);
  database.prepare("INSERT INTO loot (raid_id, character_id, item_name, awarded_by, awarded_at) VALUES (1, ?, '100% Genuine_Blade', ?, ?)").run(characterId, GM, DURING);

  const noMatch = await readGuild({ query: "Different Item" });
  assert.equal(noMatch.awards.length, 0);
  assert.equal(noMatch.drops.length, 0);
  assert.notEqual(noMatch.note, "No loot was awarded in this window.");
  assert.match(noMatch.note ?? "", /match/iu);

  const wildcardMiss = await readGuild({ query: "100%X" });
  assert.equal(wildcardMiss.awards.length, 0);
  assert.match(wildcardMiss.note ?? "", /match/iu);

  const wildcardHit = await readGuild({ query: "100% Genuine_Blade" });
  assert.equal(wildcardHit.awards.length, 1);
  assert.equal(wildcardHit.note, undefined);

  database.prepare("DELETE FROM loot").run();
  database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Season 1', 'open', 'seed', ?, ?)").run(GM, BEFORE);
  database.prepare("INSERT INTO qm_drops (season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at) VALUES (1, 1, 'Boss', 'Drop Only Ring', 0, 'unallocated', ?, ?)").run(GM, DURING);

  const dropOnly = await readGuild({ query: "Drop Only" });
  assert.equal(dropOnly.awards.length, 0);
  assert.equal(dropOnly.drops.length, 1);
  assert.equal(dropOnly.note, undefined);
});

test("set_member_rank preserves GM duties when omitted, clears with empty array, and blocks officers from clearing duties", async t => {
  const gm = open(GM);
  const officer = open(RAID_LEAD, gm.stack);
  t.after(() => gm.stack.close());

  const target = fixtureId("member.m08");
  assert.equal((await gm.json("write", "set_member_rank", { memberId: target, rank: "raider", duties: ["loot", "raid_lead"] })).outcome, "set");
  assert.equal(gm.stack.database.prepare("SELECT duties FROM members WHERE id = ?").get(target)?.["duties"], '["loot","raid_lead"]');

  const kept = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, duties: Schema.String }))(await gm.json("write", "set_member_rank", { memberId: target, rank: "reserve" }));
  assert.equal(kept.outcome, "set");
  assert.match(kept.duties, /Loot & Gear Officer/u);
  assert.equal(gm.stack.database.prepare("SELECT duties FROM members WHERE id = ?").get(target)?.["duties"], '["loot","raid_lead"]');

  assert.match((await officer.json("write", "set_member_rank", { memberId: target, rank: "trial", duties: [] })).error ?? "", /GM/u);
  assert.equal(gm.stack.database.prepare("SELECT duties FROM members WHERE id = ?").get(target)?.["duties"], '["loot","raid_lead"]');

  const cleared = Schema.decodeUnknownSync(looseStruct({ outcome: Schema.String, duties: Schema.String }))(await gm.json("write", "set_member_rank", { memberId: target, rank: "raider", duties: [] }));
  assert.equal(cleared.outcome, "set");
  assert.equal(cleared.duties, "no duties");
  assert.equal(gm.stack.database.prepare("SELECT duties FROM members WHERE id = ?").get(target)?.["duties"], "[]");
});

test("set_my_settings reports typed per-setting outcomes for news refusal, existing role, missing config, and partial saves", async t => {
  const run = open(MEMBER);
  t.after(() => run.stack.close());
  await run.call("read", "my_characters", {});
  const NEWS_ROLE = "810000000000000002";
  let mode: "refuse_put" | "has_role" | "missing_role" | "ok" = "refuse_put";

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    if (url.pathname.endsWith("/roles") && method === "GET") {
      return Response.json(mode === "missing_role" ? [] : [{ id: NEWS_ROLE, name: "Forever News" }]);
    }

    if (url.pathname.includes("/members/") && url.pathname.includes("/roles/")) {
      return mode === "refuse_put" ? new Response("{}", { status: 403 }) : new Response(null, { status: 204 });
    }

    return Response.json({ roles: mode === "has_role" ? [NEWS_ROLE] : [] });
  };

  const makeTool = (env = run.stack.env) =>
    effectTools(env, characterTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: MEMBER, requestId: "l3-news", now: BEFORE }))
      .find(item => item.definition.function.name === "set_my_settings") ?? assert.fail("missing set_my_settings");

  const decode = (raw: string) => Schema.decodeUnknownSync(looseStruct({
    outcome: Schema.optional(Schema.String),
    error: Schema.optional(Schema.String),
    saved: Schema.optional(Schema.Array(Schema.String)),
    unchanged: Schema.optional(Schema.Array(Schema.String)),
    failed: Schema.optional(Schema.Array(Schema.String)),
    timezone: Schema.optional(Schema.NullOr(Schema.String)),
  }))(JSON.parse(raw));

  const refusedOnly = decode(await runPure(makeTool().run(JSON.stringify({ newsPing: "on" }), undefined)));
  assert.ok(refusedOnly.error, "news-only refusal returns an error");
  assert.equal(refusedOnly.outcome, undefined);

  const missingGuild = decode(await runPure(makeTool({ ...run.stack.env, DISCORD_GUILD_ID: "" }).run(JSON.stringify({ newsPing: "on" }), undefined)));
  assert.ok(missingGuild.error, "missing guild config returns an error");

  mode = "missing_role";
  const missingRole = decode(await runPure(makeTool().run(JSON.stringify({ newsPing: "on" }), undefined)));
  assert.ok(missingRole.error, "missing news role config returns an error");

  mode = "has_role";
  const alreadyIn = decode(await runPure(makeTool().run(JSON.stringify({ newsPing: "on" }), undefined)));
  assert.equal(alreadyIn.outcome, "unchanged");
  assert.deepEqual(alreadyIn.saved, []);
  assert.ok((alreadyIn.unchanged?.length ?? 0) === 1);

  mode = "ok";
  const joined = decode(await runPure(makeTool().run(JSON.stringify({ newsPing: "on" }), undefined)));
  assert.equal(joined.outcome, "saved");
  assert.equal(joined.saved?.length, 1);

  mode = "refuse_put";
  const partial = decode(await runPure(makeTool().run(JSON.stringify({ timezone: "America/Denver", newsPing: "on" }), undefined)));
  assert.equal(partial.outcome, "partially_saved");
  assert.equal(partial.timezone, "America/Denver");
  assert.deepEqual(partial.saved, ["Time zone saved: America/Denver."]);
  assert.equal(partial.failed?.length, 1);
  assert.equal(run.stack.database.prepare("SELECT timezone FROM members WHERE id = ?").get(MEMBER)?.["timezone"], "America/Denver");
});
