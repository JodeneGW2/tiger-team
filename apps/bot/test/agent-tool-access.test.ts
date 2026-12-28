import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { projectCatalog } from "../src/agent-catalog.ts";
import { AGENT_TOOLS, blockedTools, evaluateToolAccess, rolesOf, type ChannelAudience, type ToolAccess, type ToolWho } from "../src/agent-tool-registry.ts";
import { classifyChannelAudience, replyAudience, resolveChannelAudience } from "../src/channel-posts.ts";
import { run, runSyncPure } from "./run-effect.ts";

const VIEW = String(1n << 10n);

const ADMINISTRATOR = String(1n << 3n);

const GUILD = "900000000000000001";

const BOT = "900000000000000002";

const OWNER = "900000000000000003";

const ROLE = {
  raider: "910000000000000001",
  officer: "910000000000000002",
  gm: "910000000000000003",
  crew: "910000000000000004",
  helper: "910000000000000005",
  stranger: "910000000000000006",
  otherBot: "910000000000000007",
} as const;

const ID = {
  category: "920000000000000001",
  officers: "920000000000000002",
  chief: "920000000000000003",
  categoryHidden: "920000000000000004",
  categoryMembers: "920000000000000005",
  categoryCrew: "920000000000000006",
  categoryStranger: "920000000000000007",
  categoryOpen: "920000000000000008",
  open: "920000000000000009",
  members: "920000000000000010",
  forum: "920000000000000011",
  strategyPost: "920000000000000012",
  review: "920000000000000013",
  officersThread: "920000000000000014",
  hiddenThread: "920000000000000015",
  otherCategoryHelper: "920000000000000016",
} as const;

const env = {
  DISCORD_BOT_TOKEN: "token",
  DISCORD_GUILD_ID: GUILD,
  DISCORD_APPLICATION_ID: BOT,
  DISCORD_RANK_ROLE_IDS: JSON.stringify({ raider: ROLE.raider, officer: ROLE.officer, gm: ROLE.gm }),
  DISCORD_CREW_ROLE_IDS: JSON.stringify({ onyx: ROLE.crew }),
  DISCORD_GM_ROLE_ID: ROLE.gm,
  DISCORD_OFFICERS_CHANNEL_ID: ID.officers,
  DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: ID.chief,
};

const allow = (id: string) => ({ id, type: 0 as const, allow: VIEW, deny: "0" });

const hidden = (...seenBy: readonly string[]) => [{ id: GUILD, type: 0 as const, allow: "0", deny: VIEW }, ...seenBy.map(allow)];

const channel = (id: string, parent: string | null, overwrites: readonly object[], type = 0) => ({ id, type, name: "synthetic", parent_id: parent, permission_overwrites: overwrites });

const CHANNELS = [
  channel(ID.category, null, hidden(ROLE.officer), 4),
  channel(ID.officers, ID.category, hidden(ROLE.officer, ROLE.helper)),
  channel(ID.chief, null, hidden(ROLE.officer, ROLE.stranger)),
  channel(ID.categoryHidden, ID.category, hidden(ROLE.officer, ROLE.helper, ROLE.otherBot)),
  channel(ID.categoryMembers, ID.category, hidden(ROLE.officer, ROLE.raider)),
  channel(ID.categoryCrew, ID.category, hidden(ROLE.officer, ROLE.crew)),
  channel(ID.categoryStranger, ID.category, hidden(ROLE.officer, ROLE.stranger)),
  channel(ID.categoryOpen, ID.category, []),
  channel(ID.open, null, []),
  channel(ID.members, null, hidden(ROLE.officer, ROLE.raider)),
  channel(ID.forum, null, hidden(ROLE.officer, ROLE.raider), 15),
  channel(ID.review, null, hidden(ROLE.officer, ROLE.raider)),
  channel(ID.otherCategoryHelper, null, hidden(ROLE.officer, ROLE.helper)),
];

const THREADS = new Map<string, object>([
  [ID.strategyPost, { type: 11, guild_id: GUILD, parent_id: ID.forum }],
  [ID.officersThread, { type: 12, guild_id: GUILD, parent_id: ID.officers }],
  [ID.hiddenThread, { type: 11, guild_id: GUILD, parent_id: ID.categoryHidden }],
]);

const ROLES = [
  { id: GUILD, permissions: VIEW },
  ...Object.values(ROLE).map(id => {
    if (id === ROLE.otherBot) return { id, permissions: "0", managed: true, tags: { bot_id: "930000000000000001" } };

    return { id, permissions: "0" };
  }),
];

const ADMIN_ROLE = { id: "910000000000000008", permissions: ADMINISTRATOR };

const discordWith = (roles: readonly object[]): typeof fetch => async input => {
  const path = new URL(String(input)).pathname.replace("/api/v10", "");

  if (path === `/guilds/${GUILD}/channels`) return Response.json(CHANNELS);

  if (path === `/guilds/${GUILD}/roles`) return Response.json(roles);

  if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: OWNER });
  const thread = THREADS.get(path.replace("/channels/", ""));

  return thread === undefined ? new Response("{}", { status: 404 }) : Response.json(thread);
};

const discord = discordWith(ROLES);

const unreachable: typeof fetch = async () => new Response("{}", { status: 403 });

interface Place {
  readonly name: string;
  readonly channelId: string;
  readonly dm: boolean;
  readonly audience: ChannelAudience;
}

const place = (name: string, channelId: string, audience: ChannelAudience): Place => ({ name, channelId, dm: false, audience });

const PLACES: readonly Place[] = [
  { name: "a DM", channelId: "940000000000000001", dm: true, audience: "public" },
  place("a public channel", ID.open, "public"),
  place("a member channel", ID.members, "members"),
  place("the officers channel", ID.officers, "officers"),
  place("chief-of-staff", ID.chief, "officers"),
  place("a hidden officers-category channel", ID.categoryHidden, "officers"),
  place("a category channel that members see", ID.categoryMembers, "members"),
  place("a category channel that a crew sees", ID.categoryCrew, "members"),
  place("a category channel that an unknown role sees", ID.categoryStranger, "public"),
  place("a category channel that everyone sees", ID.categoryOpen, "public"),
  place("a strategy post", ID.strategyPost, "members"),
  place("the log review channel", ID.review, "members"),
  place("a thread of the officers channel", ID.officersThread, "officers"),
  place("a thread of a hidden category channel", ID.hiddenThread, "officers"),
  place("a helper channel outside the category", ID.otherCategoryHelper, "public"),
];

const CALLERS = {
  member: rolesOf("raider", []),
  officer: rolesOf("officer", []),
  raidLead: rolesOf("officer", ["raid_lead"]),
  lootOfficer: rolesOf("officer", ["loot"]),
  gm: rolesOf("gm", []),
  nonMember: rolesOf(null),
} as const;

type Caller = keyof typeof CALLERS;

const PERMITTED: Readonly<Record<ToolWho, readonly Caller[]>> = {
  member: ["member", "officer", "raidLead", "lootOfficer", "gm", "nonMember"],
  officer: ["officer", "raidLead", "lootOfficer", "gm"],
  raid_lead: ["raidLead", "gm"],
  loot_officer: ["lootOfficer", "gm"],
  gm: ["gm"],
};

const TABLE: readonly [string, ToolAccess][] = Object.entries(AGENT_TOOLS);

const SOURCE_CHECKED = ["read_channel_messages", "read_strategy_post"];

const officerPlace = (where: Place): boolean => where.dm || where.audience === "officers";

async function audienceOf(where: Place, transport: typeof fetch = discord): Promise<ChannelAudience> {
  const { database, d1 } = openMigratedDatabase();

  try {
    return await run(d1, replyAudience(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), where.channelId));
  } finally {
    database.close();
  }
}

test("each place gets its audience from the channel, the officers category and the thread parent", async () => {
  for (const where of PLACES) {
    if (!where.dm) assert.equal(await audienceOf(where), where.audience, where.name);
  }
});

test("an administrator role does not take the officers category away, and it never widens a member channel", async () => {
  const transport = discordWith([...ROLES, ADMIN_ROLE]);

  assert.equal(await audienceOf(place("hidden", ID.categoryHidden, "officers"), transport), "officers");
  assert.equal(await audienceOf(place("members", ID.categoryMembers, "members"), transport), "members");
  assert.equal(await audienceOf(place("outside", ID.members, "members"), transport), "public");
});

test("an officers channel that everyone sees lends no trust to the other channels of its category", () => {
  const officersPeer = { id: ID.officers, permission_overwrites: [] };
  const target = { id: ID.categoryHidden, permission_overwrites: hidden(ROLE.officer, ROLE.helper), officersPeer };

  assert.equal(classifyChannelAudience(env, ROLES, target, OWNER, new Map()), "public");
  assert.equal(classifyChannelAudience(env, ROLES, { ...target, officersPeer: { id: ID.officers, permission_overwrites: hidden(ROLE.officer, ROLE.helper) } }, OWNER, new Map()), "officers");
});

test("when Discord cannot be read, no tool gets an officers place, and only held raids still trust the known officer channel ids", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    for (const where of PLACES) {
      const known = where.channelId === ID.officers || where.channelId === ID.chief;
      const transport = withDiscordGlobalLimit(unreachable, createDiscordGlobalLimit());

      assert.equal(await audienceOf(where, unreachable), known ? "officers" : "public", where.name);
      assert.equal(await run(d1, resolveChannelAudience(env, transport, where.channelId)), "public", where.name);
    }
  } finally {
    database.close();
  }
});

test("no officer write runs in a member channel and then hides its answer: records wait for an officers place, the rest is a confirmation", () => {
  for (const [name, access] of TABLE) {
    if (access.access === "read" || access.who === "member" || !access.private) continue;
    assert.ok(access.where !== "anywhere" || "confirmation" in access, name);
  }

  const context = { holds: CALLERS.gm, dm: false, audience: "members" } as const;

  for (const name of ["draft_boss_strategy", "link_raid_log", "set_member_rank"] as const) assert.equal(evaluateToolAccess(AGENT_TOOLS[name], context).allowed, true, name);

  for (const name of ["record_attendance", "manage_loot_incident", "open_trial_review"] as const) assert.equal(evaluateToolAccess(AGENT_TOOLS[name], context).allowed, false, name);
});

test("a tank lead role in chief-of-staff does not turn it into a member channel", () => {
  const tankLead = "910000000000000009";
  const target = { id: ID.chief, permission_overwrites: hidden(ROLE.officer, tankLead) };

  assert.equal(classifyChannelAudience({ ...env, DISCORD_DUTY_ROLE_IDS: JSON.stringify({ tank_lead: tankLead }) }, [...ROLES, { id: tankLead, permissions: "0" }], target, OWNER, new Map()), "officers");
});

test("every tool, caller and place gets the decision of its table row, and the catalog and the refusals agree", () => {
  const named: ReadOnlyTextTool[] = TABLE.map(([name]) => ({ definition: { type: "function", function: { name, description: name, parameters: {} } }, run: () => Effect.succeed(name) }));

  for (const [caller, holds] of Object.entries(CALLERS)) {
    for (const where of PLACES) {
      const context = { holds, dm: where.dm, audience: where.audience };
      const allowed: string[] = [];

      for (const [name, access] of TABLE) {
        const permitted = PERMITTED[access.who].some(item => item === caller);
        const here = access.where === "officers" ? officerPlace(where) : access.where !== "dm" || where.dm;
        const decision = evaluateToolAccess(access, context);
        const label = `${name} for ${caller} in ${where.name}`;

        assert.equal(decision.allowed, permitted && here, label);

        if (!decision.allowed) assert.equal(decision.block, permitted ? "place" : "rank", label);

        if (decision.allowed) allowed.push(name);
      }

      const catalog = runSyncPure(projectCatalog([{ name: "all", audience: "member", tools: () => named }], null, context)).map(tool => tool.definition.function.name);
      const blocked = blockedTools(context).flatMap(group => group.tools);

      assert.deepEqual(catalog, allowed, `${caller} in ${where.name}`);
      assert.deepEqual([...catalog, ...blocked].sort(), TABLE.map(([name]) => name).sort(), `${caller} in ${where.name} learns every other tool name`);
    }
  }
});

test("no private officer read is allowed where members can read, except the two that check their source channel", () => {
  const officerReads = TABLE.filter(([, access]) => access.access === "read" && access.who !== "member" && access.private);

  assert.deepEqual(officerReads.flatMap(([name, access]) => access.where === "source" ? [name] : []).sort(), SOURCE_CHECKED);

  for (const where of PLACES.filter(item => !officerPlace(item))) {
    for (const [caller, holds] of Object.entries(CALLERS)) {
      for (const [name, access] of officerReads) {
        if (SOURCE_CHECKED.includes(name)) continue;
        assert.equal(evaluateToolAccess(access, { holds, dm: false, audience: where.audience }).allowed, false, `${name} for ${caller} in ${where.name}`);
      }
    }
  }
});

test("the duty rows of the table are the ones the guild decided", () => {
  const rows = (who: ToolWho) => TABLE.flatMap(([name, access]) => access.who === who ? [name] : []).sort();

  assert.deepEqual(rows("raid_lead"), ["assign_boss_duty", "draft_boss_strategy", "raid_attendance", "record_attendance", "set_raid_groups"]);
  assert.deepEqual(rows("loot_officer"), ["manage_legendary_chain", "record_loot_award", "review_loot_items"]);
  assert.deepEqual(rows("gm"), ["manage_surveys"]);
});

test("a blocked tool gives a plain reason: the rank first, then where to ask", () => {
  const reasonOf = (name: string, holds: ReadonlySet<ToolWho>) => blockedTools({ holds, dm: false, audience: "public" }).find(group => group.tools.includes(name))?.reason;

  assert.equal(reasonOf("guild_time_off", CALLERS.officer), "Ask me in an officers channel or a DM.");
  assert.equal(reasonOf("guild_time_off", CALLERS.member), "Only officers and the GM can do this.");
  assert.equal(reasonOf("raid_attendance", CALLERS.officer), "Only the Raid Lead or the GM can do this.");
  assert.equal(reasonOf("record_loot_award", CALLERS.officer), "Only the Loot & Gear Officer or the GM can do this.");
  assert.equal(reasonOf("manage_surveys", CALLERS.gm), "Ask me in a DM.");
  assert.equal(reasonOf("confirmed_strategy", CALLERS.member), undefined);
});

const SOURCE = fileURLToPath(new URL("../src/", import.meta.url));

const CHANNEL_ID = String.raw`[\w.?]*(?:channelId|channel_id|parentId|parent_id|CHANNEL_ID)\b`;

const PLACE_RULE = new RegExp([
  String.raw`officersChannel\(`,
  String.raw`env\.DISCORD_(?:OFFICERS|CHIEF_OF_STAFF)_CHANNEL_ID`,
  String.raw`\b${CHANNEL_ID}\s*[!=]==(?!\s*(?:undefined|null|""))`,
  String.raw`(?<!typeof )[!=]==\s*${CHANNEL_ID}(?!\.)`,
  String.raw`\.(?:includes|has)\(${CHANNEL_ID}\)`,
].join("|"));

const EXCEPTIONS = {
  "agent-eval.ts": [1, "an eval case picks the officers channel to ask in"],
  "agent-tools-api.ts": [1, "the run token must name the channel of the run"],
  "bot-requests.ts": [2, "a reply and its button stay with their request"],
  "capabilities/admin.ts": [1, "a category has no messages to pin"],
  "capabilities/boss-strategy.ts": [2, "a strategy draft stays in its own forum post"],
  "capabilities/discord-reads.ts": [3, "find a channel by its id and check the source audience"],
  "capabilities/event-cancel-series.ts": [1, "a card must still be in the channel of its event"],
  "capabilities/event-create.ts": [4, "a prepared card must not move before it is saved"],
  "capabilities/event-edit.ts": [2, "a card must not move during an edit"],
  "capabilities/event-publish.ts": [1, "a card must still be in the channel of its event"],
  "capabilities/event-refusal.ts": [1, "a card must still be in the channel of its event"],
  "capabilities/events.ts": [1, "name the channel that got the card"],
  "channel-context.ts": [10, "match messages to their channel and keep private threads out"],
  "channel-posts.ts": [6, "the audience classifier, which is part of the access module"],
  "officer-dms.ts": [2, "a button works only on its own preview and retry checks its preview channel"],
  "outside-content.ts": [3, "match a message to its channel"],
} satisfies Record<string, readonly [lines: number, reason: string]>;

test("no tool file compares channel ids or adds a place rule outside the access module", () => {
  const imported = [...readFileSync(`${SOURCE}agent-tools.ts`, "utf8").matchAll(/from "\.\/([^"]+\.ts)"/gu)].map(match => match[1] ?? "");
  const files = readdirSync(SOURCE, { recursive: true, encoding: "utf8" }).filter(file => /^(?:agent-|capabilities\/|cartridges\/).*\.ts$/u.test(file));
  const found: Record<string, number> = {};

  for (const file of new Set([...imported, ...files])) {
    if (file === "agent-tool-registry.ts") continue;
    const lines = readFileSync(`${SOURCE}${file}`, "utf8").split("\n").filter(line => PLACE_RULE.test(line)).length;

    if (lines > 0) found[file] = lines;
  }

  assert.deepEqual(found, Object.fromEntries(Object.entries(EXCEPTIONS).map(([file, [lines]]) => [file, lines])), "give the rule to agent-tool-registry.ts or channel-posts.ts, or name the exception here");
});
