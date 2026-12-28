import * as Effect from "effect/Effect";
import type { DiscordEmbed, DiscordMessagePayload, DiscordFetch } from "@tiger/core/discord";
import { ADDON_FEATURES } from "@tiger/core/addon-features";
import type { D1Failed } from "./stores/d1.ts";
import type { PostOnceStore } from "./stores/post-once-store.ts";
import type { SettingsStore } from "./stores/settings-store.ts";
import { runChannelGuide, type ChannelGuideEnv } from "./channel-guide.ts";

export interface RaidToolsGuideEnv extends ChannelGuideEnv {
  readonly DISCORD_RAID_CHANNEL_ID: string;
}

export const RAID_GUIDE_REVISION = 3;

const SITE = "https://tigerteam.gg";

const COLOR = 0xe8832a;

export interface RaidGuideShots {
  readonly overview: string;
  readonly strategy: string;
  readonly checks: string;
  readonly groups: string;
  readonly recap: string;
  readonly settings: string;
}

export function readyRaidShots(features: typeof ADDON_FEATURES = ADDON_FEATURES): RaidGuideShots | null {
  const ready = new Set(features.flatMap(feature => feature.shots).filter(shot => shot.ready).map(shot => shot.file));

  function address(name: keyof RaidGuideShots): string | undefined {
    return ready.has(`raid-${name}`) ? `${SITE}/images/addon/raid-${name}.webp?v=${RAID_GUIDE_REVISION}` : undefined;
  }

  const overview = address("overview");
  const strategy = address("strategy");
  const checks = address("checks");
  const groups = address("groups");
  const recap = address("recap");
  const settings = address("settings");

  if (overview === undefined || strategy === undefined || checks === undefined || groups === undefined || recap === undefined || settings === undefined) return null;

  return { overview, strategy, checks, groups, recap, settings };
}

export function raidGuideMessage(shots: RaidGuideShots): DiscordMessagePayload {
  const section = (name: string): string => `${SITE}/addon?guide=${name}#raid-tools`;
  const plansUrl = section("plans");
  const checksUrl = section("checks");

  const embeds: readonly DiscordEmbed[] = [
    {
      title: "Get it",
      url: `${SITE}/addon`,
      color: COLOR,
      description: [
        "The installer updates the addon by itself. You need version 0.10.0 or newer. The version shows at the bottom of the hub.",
        "",
        "Type `/qm` to open the hub. Raid Tools is the **Raid** part of the sidebar.",
        "",
        "-# If you do not have the addon, go to https://tigerteam.gg/addon.",
      ].join("\n"),
    },
    {
      title: "Boss plans from Discord",
      url: plansUrl,
      color: COLOR,
      description: [
        "Raid leads plan each boss in #raid-strategies with the bot. A raid lead presses **Confirm**. Then the installer sends the plan to the addon of each raider.",
        "",
        "In the raid, the lead selects the boss. The addon opens the plan on your screen and marks your lines.",
        "",
        "A raid lead or assistant can press **Edit** in the raid. Everyone sees the change immediately, marked as not confirmed. A change from a raid lead also goes to #raid-strategies as a new draft. A raid lead confirms it there.",
      ].join("\n"),
      image: { url: shots.strategy },
    },
    { url: plansUrl, image: { url: shots.overview } },
    {
      title: "Before the pull",
      url: checksUrl,
      color: COLOR,
      description: [
        "In **Checks**, you see your own readiness and **My gear**: missing buffs, consumables, enchants and repairs.",
        "",
        "Raid leads and assistants see more:",
        "• **Pull check** lists each player who has a problem. Choose a boss to see one column for each buff and consumable. A raider who has it shows its icon. A raider who does not has a red slot. The last line names the most missing item and, for a buff, who can give it.",
        "• **Gear check** shows missing enchants and items to repair for each raider.",
        "• **Addons** shows who has an old addon, an old copy of the plan, or a part turned off.",
        "• In **Groups**, leads move players. Groups also shows which buffs are missing and who can give them.",
      ].join("\n"),
      image: { url: shots.checks },
    },
    { url: checksUrl, image: { url: shots.groups } },
    {
      title: "In the fight and after",
      url: section("recap"),
      color: COLOR,
      description: [
        "• Pull and break timers show on the screen of each raider.",
        "• Cooldown bars show battle res, defensives and utility.",
        "• The addon shows a reminder before your own cooldown.",
        "• **Recap** lists each pull, kill and wipe of the night. It shows the deaths and the boss health at the wipe.",
      ].join("\n"),
      image: { url: shots.recap },
    },
    {
      title: "Turn off what you do not use",
      url: section("settings"),
      color: COLOR,
      description: [
        "Each part has its own switch in **Settings**. When a part is off, the addon hides it. All parts are on until you turn them off.",
        "",
        "• **Boss strategy**",
        "• **Lead bar** (raid lead and assistants)",
        "• **Raid timers** (pull, break, custom, fight)",
        "• **Pull check** (buffs, consumables, resistances, durability)",
        "• **Gear check** and **My gear** (items, enchants, repairs)",
        "• **Cooldown bars** (battle res, defensives, utility)",
        "• **Reminders** (your timed and phase cooldowns)",
        "• **Fight recap** (pulls, kills, wipes, deaths)",
        "• **Raid groups, invites and totems**",
      ].join("\n"),
      image: { url: shots.settings },
    },
    {
      title: "Good to know",
      color: COLOR,
      description: [
        "• Loot and records do not change.",
        "• Discord keeps the plans. In the raid, you use the addon.",
        "• Only the raid lead and assistants see the Lead bar, the raid-wide checks and the group tools.",
      ].join("\n"),
    },
  ];

  return {
    content: "@here\n## Raid Tools in the addon\n-# Raid Tools shows boss plans, checks, timers and a recap of the night in game. Here is how it works.",
    embeds,
    allowed_mentions: { parse: [] },
  };
}

export const runRaidToolsGuide = (
  env: Omit<RaidToolsGuideEnv, "DB">,
  now: string,
  transport: DiscordFetch,
  features: typeof ADDON_FEATURES = ADDON_FEATURES,
  revision = RAID_GUIDE_REVISION,
): Effect.Effect<void, D1Failed, PostOnceStore | SettingsStore> => {
  const shots = readyRaidShots(features);

  if (shots === null) return Effect.void;

  return runChannelGuide(env, { slug: "raid-tools-guide", channelName: "raid", channelOverride: env.DISCORD_RAID_CHANNEL_ID, message: raidGuideMessage(shots) }, revision, now, transport);
};
