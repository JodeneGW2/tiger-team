import { commandPaths } from "./guide-fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { ADDON_GUIDE_LUA_PATH, BOT_GUIDE_TS_PATH, buildAll, DISCORD_PIN_MD_PATH, GUIDE_SOURCE_PATH } from "../../../scripts/build-loot-guide.ts";
import { signCommandId, type CommandComponentInput, type CommandContext, type CommandInput } from "../src/command-context.ts";
import { prepareLootCommand, handleLootComponent } from "../src/loot-commands.ts";
import { LOOT_GUIDE_POLICY_URL, LOOT_GUIDE_SECTION_IDS, LOOT_GUIDE_SECTIONS } from "../src/loot-guide-data.ts";
import { lootGuidePayload, signGuideIds } from "../src/loot-guide-commands.ts";
import { lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { quietStack } from "./quiet-stack.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPure, runWithoutOpening } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-11-20T18:00:00.000Z";

const interactionSchema = Schema.Struct({
  type: Schema.Finite,
  data: Schema.Struct({
    flags: Schema.optional(Schema.Finite),
    embeds: Schema.Array(Schema.Struct({
      title: Schema.String,
      url: Schema.optional(Schema.String),
      description: Schema.String,
      fields: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
    })),
    components: Schema.Array(Schema.Struct({
      type: Schema.Literal(1),
      components: Schema.Array(Schema.Struct({
        type: Schema.Literal(2),
        style: Schema.Finite,
        label: Schema.String,
        custom_id: Schema.String,
      })),
    })),
  }),
});

test("addon GuideData.lua, bot loot-guide-data.ts, and discord-loot-guide-pin.md stay in sync with addon/GUIDE.md", () => {
  const built = buildAll();

  assert.equal(readFileSync(ADDON_GUIDE_LUA_PATH, "utf8"), built.addonLua, "GuideData.lua matches addon/GUIDE.md");
  assert.equal(readFileSync(BOT_GUIDE_TS_PATH, "utf8"), built.botTs, "loot-guide-data.ts matches addon/GUIDE.md");
  assert.equal(readFileSync(DISCORD_PIN_MD_PATH, "utf8"), built.discordPin, "discord-loot-guide-pin.md matches addon/GUIDE.md");
  assert.equal(LOOT_GUIDE_SECTIONS.length, 6);
});

test("the guide states how long D1 keeps temporary rows as the cleanup works, and what an old addon version can do", () => {
  const topic = (heading: string) => LOOT_GUIDE_SECTIONS.flatMap(section => section.topics).find(entry => entry.heading === heading)?.text ?? assert.fail(`The guide has no topic ${heading}.`);
  const retention = topic("How long data is kept");

  assert.doesNotMatch(retention, /are deleted 24 hours after expiry/u);
  assert.match(retention, /more than 24 hours (?:past|after) their expiry/u);
  assert.match(retention, /later request/u);
  assert.match(retention, /nobody (?:makes|sends) a new request|nobody asks again/u);

  const old = topic("What happens with an old version in raid");

  assert.doesNotMatch(old, /can still claim loot normally/u);
  assert.match(old, /cannot claim/u);
  assert.match(old, /proxy claim/u);
  assert.match(old, /old addon/u);
  assert.match(old, /raider installer/u);
  assert.doesNotMatch(old, /TigerQuartermaster-Installer/u, "the raider installer is qm-installer, not a program named TigerQuartermaster-Installer");
});

test("the guide explains member sync, withdrawal, and the officer fallback", () => {
  const topics = LOOT_GUIDE_SECTIONS.flatMap(section => section.topics);
  const find = (heading: string) => topics.find(topic => topic.heading === heading)?.text ?? assert.fail(`Missing guide topic ${heading}`);

  assert.match(find("Find a guild crafter"), /raider installer sends eligible shared scans and downloads guild crafts/u);
  assert.match(find("Find a guild crafter"), /log in or reload the interface to find offline crafters/u);
  assert.match(find("Share craft scans with Discord"), /officer relay is the fallback/u);
  assert.match(find("What the addon collects and sends"), /private scans[\s\S]+save the withdrawal/u);
  assert.match(find("What the addon collects and sends"), /member watcher keeps no raw archive/u);
  assert.match(find("What the installer and uploader collect and send"), /download grant[\s\S]+update key[\s\S]+officer device token/u);
  assert.match(find("How to stop or request removal"), /qm-installer stop[\s\S]+keeps the key[\s\S]+qm-installer forget[\s\S]+revoke the key first/u);
});

test("the guide explains seasonal Legendary list priority without truncating Discord fields", () => {
  const topics = LOOT_GUIDE_SECTIONS.flatMap(section => section.topics);
  const find = (heading: string) => topics.find(topic => topic.heading === heading)?.text ?? assert.fail(`Missing guide topic ${heading}`);
  const legendary = find("Legendary lists");
  const seasons = find("Seasons and incidents");

  assert.ok(legendary.length <= 1_024, `Legendary lists is ${legendary.length} chars; must fit one Discord embed field without truncation`);
  assert.ok(seasons.length <= 1_024, `Seasons and incidents is ${seasons.length} chars; must fit one Discord embed field without truncation`);
  assert.match(legendary, /current season's opening Prized Main Spec order, fixed for the season/u);
  assert.match(legendary, /Qualified members come first; late enrollees join the back/u);
  assert.match(legendary, /Existing ownership and chain progress stay intact/u);
  assert.match(seasons, /Legendary lists follow the new season's opening Prized Main Spec order/u);
  assert.doesNotMatch(`${legendary}\n${seasons}`, /season-one order|every season/iu);
});

test("every Discord slash command named in addon/GUIDE.md exists in COMMAND_DEFINITIONS", () => {
  const paths = commandPaths();
  const source = readFileSync(GUIDE_SOURCE_PATH, "utf8");

  const discordCommands = [...source.matchAll(/`(\/(?:loot|me|raid|officer|away|events)[^`]*)`/gu)].map(match => {
    const words = (match[1] ?? "").split(" ");
    const firstOption = words.findIndex(word => word.includes(":"));

    return (firstOption === -1 ? words : words.slice(0, firstOption)).join(" ");
  });

  assert.ok(discordCommands.length >= 6, "guide mentions real Discord slash commands");

  for (const command of discordCommands) {
    assert.ok(paths.has(command), `${command} in addon/GUIDE.md is not in COMMAND_DEFINITIONS`);
  }
});

for (const size of [1_024, 1_025]) test(`a loot guide line of ${size} characters fills only valid fields`, t => {
  const section = LOOT_GUIDE_SECTIONS[0] ?? assert.fail("Missing guide section");
  const topic = section.topics[0] ?? assert.fail("Missing guide topic");
  const original = topic.text;
  t.after(() => { Object.assign(topic, { text: original }); });
  const text = "• " + "a".repeat(size - 2);
  Object.assign(topic, { text });
  const fields = lootGuidePayload(section.id, new Map()).embeds?.[0]?.fields?.filter(field => field.name === topic.heading) ?? [];

  assert.deepEqual(fields.map(field => field.value.length), size === 1_024 ? [1_024] : [1_024, 1]);
  assert.equal(fields.map(field => field.value).join(""), text);
});

test("every guide section fits Discord embed and button limits and links to the loot policy", async () => {
  const secret = "synthetic-loot-guide-secret-over-32-characters";

  for (const id of LOOT_GUIDE_SECTION_IDS) {
    const payload = lootGuidePayload(id, await signGuideIds(secret));
    const embed = payload.embeds?.[0];

    assert.ok(embed, `${id} has an embed`);
    const section = LOOT_GUIDE_SECTIONS.find(item => item.id === id);
    assert.ok(section);
    assert.equal(embed.fields?.map(field => field.value).join("\n"), section.topics.map(topic => topic.text).join("\n"), id);
    assert.ok((embed.fields?.length ?? 0) <= 25);
    assert.equal(embed.url, LOOT_GUIDE_POLICY_URL);
    assert.ok(JSON.stringify(embed).length < 6_000, `${id} fits Discord embed size limit`);
    assert.ok((embed.fields ?? []).every(field => field.name.length <= 256 && field.value.length <= 1_024), `${id} fields fit Discord limits`);
    assert.equal(payload.components?.length, 2, `${id} has two button rows`);
    assert.ok((payload.components ?? []).every(row => row.components.length === 3), `${id} has three buttons per row`);
  }
});

test("/loot guide gives the retry reply when the signing call fails", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const ctx: CommandContext = { env: { ...stack.env, FORM_SECRET: "" }, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), now: NOW };

  const input: CommandInput = {
    id: "1", actorId: "300000000000000001", token: "tok", channelId: "500000000000000001",
    name: "qm", path: ["qm", "guide"], values: new Map(), users: {},
  };

  const reply = await runWithoutOpening(await prepareLootCommand(input, ctx));

  assert.match(JSON.stringify(await reply?.json()), /Try again in a minute/u);
});

test("/loot guide replies privately with the chosen section and buttons switch sections in place", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const ctx: CommandContext = { env: stack.env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), now: NOW };

  const defaultInput: CommandInput = {
    id: "1", actorId: "300000000000000001", token: "tok", channelId: "500000000000000001",
    name: "qm", path: ["qm", "guide"], values: new Map(), users: {},
  };

  const defaultReply = Schema.decodeUnknownSync(interactionSchema)(await (await runWithoutOpening(await prepareLootCommand(defaultInput, ctx)))?.json());

  assert.equal(defaultReply.type, 4);
  assert.equal(defaultReply.data.flags, 64);
  assert.match(defaultReply.data.embeds[0]?.title ?? "", /Raiders$/u);
  assert.equal(defaultReply.data.components[0]?.components[0]?.style, 1, "Raiders button is active");

  const privacyInput: CommandInput = { ...defaultInput, values: new Map([["section", "privacy"]]) };
  const privacyReply = Schema.decodeUnknownSync(interactionSchema)(await (await runWithoutOpening(await prepareLootCommand(privacyInput, ctx)))?.json());

  assert.match(privacyReply.data.embeds[0]?.title ?? "", /Consent and privacy$/u);
  assert.equal(privacyReply.data.components[1]?.components[1]?.style, 1, "Privacy button is active");

  const componentInput: CommandComponentInput = {
    id: "2", type: 3, actorId: "300000000000000001", token: "tok", channelId: "500000000000000001",
    customId: await signCommandId("loot", "guide", "updates", stack.env.FORM_SECRET),
    values: new Map(), selectedValues: [], messageId: "900000000000000001",
  };

  const switched = Schema.decodeUnknownSync(interactionSchema)(await (await handleLootComponent(componentInput, ctx))?.json());

  assert.equal(switched.type, 7, "clicking a section button updates the guide message in place");
  assert.match(switched.data.embeds[0]?.title ?? "", /Updates$/u);
  assert.equal(switched.data.components[1]?.components[0]?.style, 1, "Updates button is active");
});

test("loot_guide chat tool returns overview, specific sections, and keyword matches", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const tool = (effectTools(stack.env, lootGearTools(stack.env, { requestId: "synthetic-read", requester: "300000000000000001", now: NOW }))).find(item => item.definition.function.name === "loot_guide");

  assert.ok(tool, "loot_guide tool exists");

  for (const args of ['{"limit":1e400}', '{"__proto__":1}']) {
    assert.equal(await runPure(tool.run(args)), await runPure(tool.run("{}")));
  }

  const overview = Schema.decodeUnknownSync(Schema.Struct({ sections: Schema.Array(Schema.Struct({ id: Schema.String })) }))(JSON.parse(await runPure(tool.run("{}"))));

  assert.equal(overview.sections.length, 6);

  const privacy = Schema.decodeUnknownSync(Schema.Struct({ section: Schema.Struct({ id: Schema.String, topics: Schema.Array(Schema.Struct({ heading: Schema.String, text: Schema.String })) }) }))(JSON.parse(await runPure(tool.run(JSON.stringify({ section: "privacy" })))));

  assert.equal(privacy.section.id, "privacy");
  assert.ok(privacy.section.topics.some(topic => topic.text.includes("Quartermaster is required for guild raids")));
  assert.ok(privacy.section.topics.some(topic => topic.text.includes("Cloudflare D1")));

  const searched = Schema.decodeUnknownSync(Schema.Struct({ matches: Schema.Array(Schema.Struct({ id: Schema.String })) }))(JSON.parse(await runPure(tool.run(JSON.stringify({ query: "Proxy here" })))));

  assert.ok(searched.matches.some(match => match.id === "loot-masters"));
});
