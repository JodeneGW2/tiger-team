import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fakeDiscord } from "./guide-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { ADDON_FEATURES } from "@tiger/core/addon-features";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { guideMessage, readyGuideShots, runProfessionsGuide as runProfessionsGuideEffect, type ProfessionsGuideEnv } from "../src/professions-guide.ts";
import { run as runTestEffect, type WithDb } from "./run-effect.ts";

const runProfessionsGuide = (
  env: WithDb<ProfessionsGuideEnv>,
  ...rest: Parameters<typeof runProfessionsGuideEffect> extends [unknown, ...infer R] ? R : never
): Promise<void> => runTestEffect(env, runProfessionsGuideEffect(env, ...rest));

const GUILD = "400000000000000001";

const PROFESSIONS = "500000000000000001";

const professionChannels = [{ id: PROFESSIONS, type: 0, name: "professions" }];

const OTHER = "500000000000000002";

const T = (minute: number) => `2026-12-04T12:${String(minute).padStart(2, "0")}:00.000Z`;

const READY = ADDON_FEATURES.map(feature => ({ ...feature, shots: feature.shots.map(shot => ({ ...shot, ready: true })) }));

const NOT_READY = READY.map(feature => ({ ...feature, shots: feature.shots.map(shot => ({ ...shot, ready: shot.file !== "work-orders-board" })) }));

function setup(extra: Partial<ProfessionsGuideEnv> = {}) {
  const opened = openMigratedDatabase();
  const env: WithDb<ProfessionsGuideEnv> = { DB: opened.d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_BOT_TOKEN: "t", DISCORD_GUILD_ID: GUILD, ...extra };
  const rows = () => opened.database.prepare("SELECT key FROM settings WHERE key LIKE 'professions_guide%' AND key <> 'professions_guide_run' ORDER BY key").all().map(row => String(row["key"]));

  return { env, rows, database: opened.database };
}

function quiet(t: TestContext): string[] {
  const lines: string[] = [];

  t.mock.method(console, "info", (line: string) => { lines.push(line); });
  t.mock.method(console, "warn", (line: string) => { lines.push(line); });

  return lines;
}

test("until all four screenshots are ready, nothing is read, posted, or edited", async () => {
  const { env, rows } = setup();
  const fake = fakeDiscord(professionChannels);

  assert.equal(readyGuideShots(NOT_READY), null);
  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), NOT_READY);
  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), ADDON_FEATURES.map(feature => ({ ...feature, shots: feature.shots.map(shot => ({ ...shot, ready: false })) })));

  assert.deepEqual(fake.calls, []);
  assert.deepEqual(rows(), []);
});

test("the guide uses the four screenshot file names of addon-features.ts", () => {
  const shots = readyGuideShots(READY);

  assert.deepEqual(shots, {
    browse: "https://tigerteam.gg/images/addon/professions-browse.webp?v=2",
    recipe: "https://tigerteam.gg/images/addon/professions-recipe.webp?v=2",
    request: "https://tigerteam.gg/images/addon/work-orders-request.webp?v=2",
    board: "https://tigerteam.gg/images/addon/work-orders-board.webp?v=2",
  });
});

test("the channel is the one text channel named professions", async t => {
  const lines = quiet(t);

  for (const [name, channels, outcome] of [
    ["no match", [{ id: OTHER, type: 0, name: "general" }, { id: OTHER, type: 2, name: "professions" }], "no_channel"],
    ["two matches", [{ id: PROFESSIONS, type: 0, name: "professions" }, { id: OTHER, type: 0, name: "professions" }], "ambiguous_channel"],
  ] as const) {
    const { env, rows } = setup();
    const fake = fakeDiscord(channels);

    await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

    assert.deepEqual(fake.posts, [], name);
    assert.deepEqual(rows(), ["professions_guide_missing"], name);
    assert.ok(lines.some(line => line.includes(`"outcome":"${outcome}"`)), name);

    const lookups = fake.calls.length;

    await runProfessionsGuide(env, T(30), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
    assert.equal(fake.calls.length, lookups, `${name}: no second lookup inside the hour`);
  }

  const later = setup();
  const late = fakeDiscord([{ id: OTHER, type: 0, name: "general" }]);

  await runProfessionsGuide(later.env, "2026-12-04T12:00:00.000Z", withDiscordGlobalLimit(late.transport, createDiscordGlobalLimit()), READY);
  late.calls.length = 0;
  await runProfessionsGuide(later.env, "2026-12-04T13:00:00.000Z", withDiscordGlobalLimit(late.transport, createDiscordGlobalLimit()), READY);
  assert.ok(late.calls.includes(`GET /guilds/${GUILD}/channels`), "the lookup runs again after an hour");

  const { env } = setup();
  const fake = fakeDiscord([{ id: OTHER, type: 0, name: "general" }, { id: PROFESSIONS, type: 0, name: "professions" }, { id: "500000000000000003", type: 2, name: "professions" }]);

  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.ok(fake.calls.includes(`GET /guilds/${GUILD}/channels`));
  assert.ok(fake.calls.includes(`POST /channels/${PROFESSIONS}/messages`));
});

test("a channel override skips the lookup", async () => {
  const { env } = setup({ DISCORD_PROFESSIONS_CHANNEL_ID: OTHER });
  const fake = fakeDiscord([]);

  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.ok(!fake.calls.some(call => call.includes("/guilds/")));
  assert.ok(fake.calls.includes(`POST /channels/${OTHER}/messages`));
  assert.deepEqual(fake.pins, fake.messages.map(message => message.id));
});

test("an override that is not a channel ID is refused", async () => {
  const { env } = setup({ DISCORD_PROFESSIONS_CHANNEL_ID: "professions" });
  const fake = fakeDiscord(professionChannels);

  await assert.rejects(runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY), /invalid/u);
  assert.deepEqual(fake.calls, []);
});

test("the guide posts once, is pinned, and a later run does nothing", async () => {
  const { env, rows } = setup();
  const fake = fakeDiscord(professionChannels);

  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  const calls = fake.calls.length;
  await runProfessionsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  await runProfessionsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.equal(fake.posts.length, 1);
  assert.deepEqual(fake.pins, fake.messages.map(message => message.id));
  assert.equal(fake.calls.length, calls, "no Discord call after the guide is posted and pinned");
  assert.deepEqual(rows(), ["professions_guide", "professions_guide_pinned", "professions_guide_rev"]);
  assert.equal(fake.edits.length, 0);
});

test("a failed pin is retried by a later run without a second post", async () => {
  const { env, rows } = setup();
  const fake = fakeDiscord(professionChannels);

  fake.failPins(1);
  await assert.rejects(runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY));
  assert.deepEqual(rows(), ["professions_guide", "professions_guide_rev"]);

  await runProfessionsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  await runProfessionsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.equal(fake.posts.length, 1);
  assert.deepEqual(fake.pins, [fake.messages[0]?.id]);
  assert.deepEqual(rows(), ["professions_guide", "professions_guide_pinned", "professions_guide_rev"]);
});

test("a pin refused (403), a full pin list (400) or a pin of a deleted guide (404) is recorded once, so later runs do not fail", async t => {
  for (const status of [400, 403, 404]) {
    await t.test(String(status), async t => {
      const lines = quiet(t);
      const { env, rows } = setup();
      const fake = fakeDiscord(professionChannels);

      fake.failPins(1, status);
      await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
      await runProfessionsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

      assert.equal(fake.posts.length, 1);
      assert.deepEqual(fake.pins, []);
      assert.deepEqual(rows(), ["professions_guide", "professions_guide_pinned", "professions_guide_rev"]);
      assert.ok(lines.some(line => line.includes(`"outcome":"pin_skipped","status":${status}`)));
    });
  }
});

test("a second run inside the lease does nothing", async () => {
  const { env } = setup();
  const fake = fakeDiscord(professionChannels);

  fake.failPins(1);
  await assert.rejects(runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY));
  await runProfessionsGuide(env, T(2), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.deepEqual(fake.pins, []);
});

test("a post that Discord accepted but the bot did not record is not posted again", async () => {
  const { env, rows, database } = setup();
  const fake = fakeDiscord(professionChannels);

  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  database.prepare("DELETE FROM settings WHERE key LIKE 'professions_guide%'").run();
  await runProfessionsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.equal(fake.posts.length, 1);
  assert.equal(fake.pins.length, 2, "the recovered message is pinned again, which is safe");
  assert.deepEqual(rows(), ["professions_guide", "professions_guide_pinned", "professions_guide_rev"]);
});

test("a raised revision edits the posted message once, with its marker, and posts nothing new", async () => {
  const { env } = setup();
  const fake = fakeDiscord(professionChannels);

  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 1);
  const [first] = fake.messages.map(message => message.id);

  await runProfessionsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 2);
  await runProfessionsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 2);

  assert.equal(fake.posts.length, 1);
  assert.equal(fake.edits.length, 1);
  assert.deepEqual(fake.messages.map(message => message.id), [first]);

  const shots = readyGuideShots(READY);

  assert.ok(shots !== null);
  assert.equal(fake.messages[0]?.content, withHiddenMarker(guideMessage(shots), "tiger-team:job:professions-guide").content);
});

test("an edit of a deleted (404) or refused (403) post is skipped once, so later runs do not fail", async t => {
  quiet(t);

  for (const status of [404, 403]) {
    const { env } = setup();
    const fake = fakeDiscord(professionChannels);

    await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 1);

    const transport: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH" && status === 403) return Response.json({ message: "Missing Access" }, { status });

      return fake.transport(input, init);
    };

    if (status === 404) fake.messages.splice(0, 1);

    await runProfessionsGuide(env, T(5), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), READY, 2);
    const calls = fake.calls.length;
    await runProfessionsGuide(env, T(10), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), READY, 2);

    assert.equal(fake.calls.length, calls, String(status));
    assert.equal(fake.edits.length, 0, String(status));
    assert.equal(fake.posts.length, 1, String(status));
  }
});

function embedLength(embed: ReturnType<typeof guideMessage>["embeds"] extends readonly (infer E)[] | undefined ? E : never): number {
  return (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text.length ?? 0) + (embed.author?.name.length ?? 0)
    + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
}

test("the message stays inside the Discord limits", () => {
  const shots = readyGuideShots(READY);

  assert.ok(shots !== null);
  const message = withHiddenMarker(guideMessage(shots), "tiger-team:job:professions-guide");
  const embeds = message.embeds ?? [];

  assert.ok((message.content ?? "").length <= 2_000);
  assert.ok(embeds.length >= 1 && embeds.length <= 10, `${embeds.length} embeds`);
  assert.ok(embeds.reduce((sum, embed) => sum + embedLength(embed), 0) <= 6_000);

  for (const embed of embeds) {
    assert.ok((embed.title?.length ?? 0) <= 256);
    assert.ok((embed.description?.length ?? 0) <= 4_096);
  }

  const images = embeds.flatMap(embed => embed.image === undefined ? [] : [embed.image.url]);

  assert.deepEqual(images, [shots.browse, shots.recipe, shots.request, shots.board]);

  const urls = embeds.filter(embed => embed.image !== undefined).map(embed => embed.url);

  assert.equal(urls[0], urls[1], "the two Professions screenshots share one url");
  assert.equal(urls[2], urls[3], "the two Work Orders screenshots share one url");
  assert.notEqual(urls[1], urls[2]);
  assert.ok([shots.browse, shots.recipe, shots.request, shots.board].every(url => /^https:\/\/tigerteam\.gg\/images\/addon\/[a-z-]+\.webp\?v=\d+$/u.test(url)));
});

test("the message shows @here but names no member, role or channel, and alone it pings nobody", () => {
  const shots = readyGuideShots(READY);

  assert.ok(shots !== null);
  const message = guideMessage(shots);
  const text = JSON.stringify(message);

  assert.ok((message.content ?? "").startsWith("@here\n"));
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.doesNotMatch(text, /<@|@everyone|<#/u);
});

test("only the first post pings @here; an edit pings nobody", async () => {
  const { env } = setup();
  const fake = fakeDiscord(professionChannels);

  await runProfessionsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 1);
  await runProfessionsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 2);

  assert.equal(fake.posts.length, 1);
  assert.equal(fake.edits.length, 1);
  assert.deepEqual(JSON.parse(fake.posts[0] ?? "{}").allowed_mentions, { parse: ["everyone"] });
  assert.deepEqual(JSON.parse(fake.edits[0] ?? "{}").allowed_mentions, { parse: [] });
});

test("the guide names only commands that exist, and the sign-in address", () => {
  const shots = readyGuideShots(READY);

  assert.ok(shots !== null);
  const text = JSON.stringify(guideMessage(shots));
  const commands = [...text.matchAll(/`(\/[^`]+)`/gu)].map(match => match[1]);

  assert.deepEqual(commands, ["/qm professions", "/craft order", "/qm advanced"]);

  const craft = COMMAND_DEFINITIONS.find(command => command.name === "craft");

  assert.ok(craft !== undefined && craft.options.some(option => option.name === "order"), "/craft order is a bot command");
  assert.deepEqual("contexts" in craft ? craft.contexts : [], [0, 1], "/craft order works in the server and in a DM with the bot");
  assert.match(text, /https:\/\/tigerteam\.gg\/addon\./u);
  assert.match(text, /1 to 20/u);
  assert.match(text, /7 days/u);
});
