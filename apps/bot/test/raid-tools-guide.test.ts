import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fakeDiscord } from "./guide-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { ADDON_FEATURES } from "@tiger/core/addon-features";
import { raidGuideMessage, readyRaidShots, runRaidToolsGuide as runRaidToolsGuideEffect, type RaidToolsGuideEnv } from "../src/raid-tools-guide.ts";
import { run as runTestEffect, type WithDb } from "./run-effect.ts";

const runRaidToolsGuide = (
  env: WithDb<RaidToolsGuideEnv>,
  ...rest: Parameters<typeof runRaidToolsGuideEffect> extends [unknown, ...infer R] ? R : never
): Promise<void> => runTestEffect(env, runRaidToolsGuideEffect(env, ...rest));

const GUILD = "400000000000000001";

const RAID = "500000000000000001";

const T = (minute: number) => `2026-12-04T12:${String(minute).padStart(2, "0")}:00.000Z`;

const READY = ADDON_FEATURES.map(feature => ({ ...feature, shots: feature.shots.map(shot => ({ ...shot, ready: true })) }));

const NOT_READY = READY.map(feature => ({ ...feature, shots: feature.shots.map(shot => ({ ...shot, ready: shot.file !== "raid-settings" })) }));

function setup(extra: Partial<RaidToolsGuideEnv> = {}) {
  const opened = openMigratedDatabase();
  const env: WithDb<RaidToolsGuideEnv> = { DB: opened.d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_BOT_TOKEN: "t", DISCORD_GUILD_ID: GUILD, DISCORD_RAID_CHANNEL_ID: RAID, ...extra };
  const rows = () => opened.database.prepare("SELECT key FROM settings WHERE key LIKE 'raid_tools_guide%' AND key <> 'raid_tools_guide_run' ORDER BY key").all().map(row => String(row["key"]));

  return { env, rows, database: opened.database };
}

function quiet(t: TestContext): string[] {
  const lines: string[] = [];

  t.mock.method(console, "info", (line: string) => { lines.push(line); });
  t.mock.method(console, "warn", (line: string) => { lines.push(line); });

  return lines;
}

test("until all six screenshots are ready, nothing is read, posted, or edited", async () => {
  const { env, rows } = setup();
  const fake = fakeDiscord();

  assert.equal(readyRaidShots(NOT_READY), null);
  await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), NOT_READY);
  await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), ADDON_FEATURES.map(feature => ({ ...feature, shots: feature.shots.map(shot => ({ ...shot, ready: false })) })));

  assert.deepEqual(fake.calls, []);
  assert.deepEqual(rows(), []);
});

test("the guide uses the six screenshot file names of addon-features.ts", () => {
  const shots = readyRaidShots(READY);

  assert.deepEqual(shots, {
    overview: "https://tigerteam.gg/images/addon/raid-overview.webp?v=3",
    strategy: "https://tigerteam.gg/images/addon/raid-strategy.webp?v=3",
    checks: "https://tigerteam.gg/images/addon/raid-checks.webp?v=3",
    groups: "https://tigerteam.gg/images/addon/raid-groups.webp?v=3",
    recap: "https://tigerteam.gg/images/addon/raid-recap.webp?v=3",
    settings: "https://tigerteam.gg/images/addon/raid-settings.webp?v=3",
  });
});

test("the guide goes to the channel of DISCORD_RAID_CHANNEL_ID, with no lookup by name", async () => {
  const { env } = setup();
  const fake = fakeDiscord();

  await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.ok(!fake.calls.some(call => call.includes("/guilds/")));
  assert.ok(fake.calls.includes(`POST /channels/${RAID}/messages`));
  assert.deepEqual(fake.pins, fake.messages.map(message => message.id));
});

test("an override that is not a channel ID is refused", async () => {
  const { env } = setup({ DISCORD_RAID_CHANNEL_ID: "raid" });
  const fake = fakeDiscord();

  await assert.rejects(runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY), /invalid/u);
  assert.deepEqual(fake.calls, []);
});

test("the guide posts once, is pinned, and a later run does nothing", async () => {
  const { env, rows } = setup();
  const fake = fakeDiscord();

  await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  const calls = fake.calls.length;
  await runRaidToolsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  await runRaidToolsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.equal(fake.posts.length, 1);
  assert.deepEqual(fake.pins, fake.messages.map(message => message.id));
  assert.equal(fake.calls.length, calls, "no Discord call after the guide is posted and pinned");
  assert.deepEqual(rows(), ["raid_tools_guide", "raid_tools_guide_pinned", "raid_tools_guide_rev"]);
  assert.equal(fake.edits.length, 0);
});

test("a failed pin is retried by a later run without a second post", async () => {
  const { env, rows } = setup();
  const fake = fakeDiscord();

  fake.failPins(1);
  await assert.rejects(runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY));
  assert.deepEqual(rows(), ["raid_tools_guide", "raid_tools_guide_rev"]);

  await runRaidToolsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  await runRaidToolsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.equal(fake.posts.length, 1);
  assert.deepEqual(fake.pins, [fake.messages[0]?.id]);
  assert.deepEqual(rows(), ["raid_tools_guide", "raid_tools_guide_pinned", "raid_tools_guide_rev"]);
});

test("a pin refused (403) or of a deleted guide (404) is recorded once, so later runs do not fail", async t => {
  for (const status of [403, 404]) {
    await t.test(String(status), async t => {
      const lines = quiet(t);
      const { env, rows } = setup();
      const fake = fakeDiscord();

      fake.failPins(1, status);
      await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
      await runRaidToolsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

      assert.equal(fake.posts.length, 1);
      assert.deepEqual(fake.pins, []);
      assert.deepEqual(rows(), ["raid_tools_guide", "raid_tools_guide_pinned", "raid_tools_guide_rev"]);
      assert.ok(lines.some(line => line.includes(`"outcome":"pin_skipped","status":${status}`)));
    });
  }
});

test("a second run inside the lease does nothing", async () => {
  const { env } = setup();
  const fake = fakeDiscord();

  fake.failPins(1);
  await assert.rejects(runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY));
  await runRaidToolsGuide(env, T(2), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.deepEqual(fake.pins, []);
});

test("a post that Discord accepted but the bot did not record is not posted again", async () => {
  const { env, rows, database } = setup();
  const fake = fakeDiscord();

  await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);
  database.prepare("DELETE FROM settings WHERE key LIKE 'raid_tools_guide%'").run();
  await runRaidToolsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY);

  assert.equal(fake.posts.length, 1);
  assert.equal(fake.pins.length, 2, "the recovered message is pinned again, which is safe");
  assert.deepEqual(rows(), ["raid_tools_guide", "raid_tools_guide_pinned", "raid_tools_guide_rev"]);
});

test("a raised revision edits the posted message once, with its marker, and posts nothing new", async () => {
  const { env } = setup();
  const fake = fakeDiscord();

  await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 1);
  const [first] = fake.messages.map(message => message.id);

  await runRaidToolsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 2);
  await runRaidToolsGuide(env, T(10), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 2);

  assert.equal(fake.posts.length, 1);
  assert.equal(fake.edits.length, 1);
  assert.deepEqual(fake.messages.map(message => message.id), [first]);

  const shots = readyRaidShots(READY);

  assert.ok(shots !== null);
  assert.equal(fake.messages[0]?.content, withHiddenMarker(raidGuideMessage(shots), "tiger-team:job:raid-tools-guide").content);
});

test("an edit of a deleted (404) or refused (403) post is skipped once, so later runs do not fail", async t => {
  quiet(t);

  for (const status of [404, 403]) {
    const { env } = setup();
    const fake = fakeDiscord();

    await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 1);

    const transport: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH" && status === 403) return Response.json({ message: "Missing Access" }, { status });

      return fake.transport(input, init);
    };

    if (status === 404) fake.messages.splice(0, 1);

    await runRaidToolsGuide(env, T(5), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), READY, 2);
    const calls = fake.calls.length;
    await runRaidToolsGuide(env, T(10), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), READY, 2);

    assert.equal(fake.calls.length, calls, String(status));
    assert.equal(fake.edits.length, 0, String(status));
    assert.equal(fake.posts.length, 1, String(status));
  }
});

function embedLength(embed: ReturnType<typeof raidGuideMessage>["embeds"] extends readonly (infer E)[] | undefined ? E : never): number {
  return (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text.length ?? 0) + (embed.author?.name.length ?? 0)
    + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
}

test("the message stays inside the Discord limits", () => {
  const shots = readyRaidShots(READY);

  assert.ok(shots !== null);
  const message = withHiddenMarker(raidGuideMessage(shots), "tiger-team:job:raid-tools-guide");
  const embeds = message.embeds ?? [];

  assert.ok((message.content ?? "").length <= 2_000);
  assert.ok(embeds.length >= 1 && embeds.length <= 10, `${embeds.length} embeds`);
  assert.ok(embeds.reduce((sum, embed) => sum + embedLength(embed), 0) <= 6_000);

  for (const embed of embeds) {
    assert.ok((embed.title?.length ?? 0) <= 256);
    assert.ok((embed.description?.length ?? 0) <= 4_096);
  }

  const images = embeds.flatMap(embed => embed.image === undefined ? [] : [embed.image.url]);

  assert.deepEqual(images, [shots.strategy, shots.overview, shots.checks, shots.groups, shots.recap, shots.settings]);

  const urls = embeds.filter(embed => embed.image !== undefined).map(embed => embed.url);

  assert.equal(urls[0], urls[1], "the strategy and overview screenshots share one url");
  assert.equal(urls[2], urls[3], "the checks and groups screenshots share one url");
  assert.ok(Object.values(shots).every(url => /^https:\/\/tigerteam\.gg\/images\/addon\/raid-[a-z]+\.webp\?v=\d+$/u.test(url)));
  assert.ok(urls.every(url => url?.startsWith("https://tigerteam.gg/addon?guide=") && url.endsWith("#raid-tools")), "each screenshot embed links to the Raid Tools tab");

  const titled = embeds.filter(embed => embed.title !== undefined && embed.url !== undefined).map(embed => embed.url);
  assert.equal(new Set(titled).size, titled.length, "no two titled sections share a url");
});

test("the shipped screenshots are ready, so the guide posts after the deploy", () => {
  assert.notEqual(readyRaidShots(), null, "all six raid screenshots in addon-features.ts are ready");
});

test("the message shows @here but names no member, role or channel, and alone it pings nobody", () => {
  const shots = readyRaidShots(READY);

  assert.ok(shots !== null);
  const message = raidGuideMessage(shots);
  const text = JSON.stringify(message);

  assert.ok((message.content ?? "").startsWith("@here\n"));
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.doesNotMatch(text, /<@|@everyone|<#/u);
});

test("only the first post pings @here; an edit pings nobody", async () => {
  const { env } = setup();
  const fake = fakeDiscord();

  await runRaidToolsGuide(env, T(0), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 1);
  await runRaidToolsGuide(env, T(5), withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), READY, 2);

  assert.equal(fake.posts.length, 1);
  assert.equal(fake.edits.length, 1);
  assert.deepEqual(JSON.parse(fake.posts[0] ?? "{}").allowed_mentions, { parse: ["everyone"] });
  assert.deepEqual(JSON.parse(fake.edits[0] ?? "{}").allowed_mentions, { parse: [] });
});

test("the guide names the real command, the addon version and the nine settings switches", () => {
  const shots = readyRaidShots(READY);

  assert.ok(shots !== null);
  const text = JSON.stringify(raidGuideMessage(shots));
  const commands = [...text.matchAll(/`(\/[^`]+)`/gu)].map(match => match[1]);

  assert.deepEqual(commands, ["/qm"]);
  assert.match(text, /0\.10\.0/u);
  assert.match(text, /https:\/\/tigerteam\.gg\/addon\./u);

  const embeds = raidGuideMessage(shots).embeds ?? [];
  const switches = embeds.find(embed => embed.title === "Turn off what you do not use")?.description?.split("\n").filter(line => line.startsWith("• ")) ?? [];

  assert.equal(switches.length, 9);
});
