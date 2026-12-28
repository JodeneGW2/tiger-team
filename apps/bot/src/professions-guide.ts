import * as Effect from "effect/Effect";
import type { DiscordEmbed, DiscordMessagePayload, DiscordFetch } from "@tiger/core/discord";
import { ADDON_FEATURES } from "@tiger/core/addon-features";
import type { D1Failed } from "./stores/d1.ts";
import type { PostOnceStore } from "./stores/post-once-store.ts";
import type { SettingsStore } from "./stores/settings-store.ts";
import { runChannelGuide, type ChannelGuideEnv } from "./channel-guide.ts";

export interface ProfessionsGuideEnv extends ChannelGuideEnv {
  readonly DISCORD_PROFESSIONS_CHANNEL_ID?: string;
}

export const GUIDE_REVISION = 2;

const SITE = "https://tigerteam.gg";

const COLOR = 0xe8832a;

export interface GuideShots {
  readonly browse: string;
  readonly recipe: string;
  readonly request: string;
  readonly board: string;
}

export function readyGuideShots(features: typeof ADDON_FEATURES = ADDON_FEATURES): GuideShots | null {
  const shots = features.flatMap(feature => feature.shots);

  function address(file: string): string | undefined {
    return shots.some(shot => shot.file === file && shot.ready) ? `${SITE}/images/addon/${file}.webp?v=${GUIDE_REVISION}` : undefined;
  }

  const browse = address("professions-browse");
  const recipe = address("professions-recipe");
  const request = address("work-orders-request");
  const board = address("work-orders-board");

  return browse === undefined || recipe === undefined || request === undefined || board === undefined ? null : { browse, recipe, request, board };
}

export function guideMessage(shots: GuideShots): DiscordMessagePayload {
  const professionsUrl = `${SITE}/addon#professions`;
  const workOrdersUrl = `${SITE}/addon#work-orders`;

  const embeds: readonly DiscordEmbed[] = [
    {
      title: "Get the addon",
      url: `${SITE}/addon`,
      color: COLOR,
      description: [
        "Go to https://tigerteam.gg/addon. Sign in with Discord and run the installer. You do this one time.",
        "The installer shares your profession scans with the guild. It also carries your work orders.",
      ].join("\n"),
    },
    {
      title: "Professions: who can craft what",
      url: professionsUrl,
      color: COLOR,
      description: [
        "See who in the guild can craft an item. It also finds crafters who are offline.",
        "",
        "1. Open each of your profession windows one time. The addon scans your recipes.",
        "2. Open **Professions** in the addon, or type `/qm professions` in game.",
        "3. Search for a recipe, an item, or a crafter. Or pick a profession.",
        "4. Select a recipe to see who can craft it and what it needs.",
        "5. Log out or reload. This saves your scans, and the installer shares them with the guild.",
        "",
        "-# You can turn sharing off in the addon Settings.",
      ].join("\n"),
      image: { url: shots.browse },
    },
    { url: professionsUrl, image: { url: shots.recipe } },
    {
      title: "Work Orders: ask a crafter",
      url: workOrdersUrl,
      color: COLOR,
      description: [
        "Ask a guild crafter to make an item for you. Or pick up an order and craft it. Work Orders is in the **Guild** part of the addon sidebar.",
        "",
        "**Request an order**",
        "1. Find the recipe in Professions and select **Request order**.",
        "2. Set the quantity (1 to 20). Say if you bring all, some, or none of the materials.",
        "3. Add a note if you want. You can also pick one crafter for the order.",
        "",
        "**Craft an order**",
        "1. Crafters see open orders under **Available**. One of them claims it.",
        "2. The crafter makes the item and marks it **Ready**.",
        "3. Trade in the game. Then the requester selects **Complete**.",
        "",
        "The requester can cancel an order until it is ready. An open or claimed order ends after 7 days.",
      ].join("\n"),
      image: { url: shots.request },
    },
    { url: workOrdersUrl, image: { url: shots.board } },
    {
      title: "Request from Discord",
      color: COLOR,
      description: [
        "You do not need the game to ask for a craft. This works in any channel and in a DM with the bot.",
        "",
        "• Type `/craft order`. Pick the recipe from the list, and say if you have the materials. You can add a quantity, one crafter, and a note.",
        "• Or ask the bot in your own words. Mention it in a channel, or send it a DM. For example: *craft me 2 Runecloth Bags, I have the cloth*.",
        "• Ask the bot *who can craft Lionheart Helm* or *who has Enchanting*. It answers from the shared scans.",
        "",
        "The order goes on the same board. Crafters claim it, make it and mark it **Ready** in the addon.",
      ].join("\n"),
    },
    {
      title: "Good to know",
      color: COLOR,
      description: [
        "• Each action reloads your UI by itself. In combat, or inside a dungeon or raid, it waits until that ends.",
        "• Guild members see changes on the board in game within seconds.",
        "• The server decides. What you see first in game can change when the server answers.",
        "• With a ZIP-only install, you move orders by hand. Open `/qm advanced`.",
      ].join("\n"),
    },
  ];

  return {
    content: "@here\n## Professions and Work Orders\n-# Find a crafter. Ask for a craft, in game or in Discord. Here is how it works.",
    embeds,
    allowed_mentions: { parse: [] },
  };
}

export const runProfessionsGuide = (
  env: Omit<ProfessionsGuideEnv, "DB">,
  now: string,
  transport: DiscordFetch,
  features: typeof ADDON_FEATURES = ADDON_FEATURES,
  revision = GUIDE_REVISION,
): Effect.Effect<void, D1Failed, PostOnceStore | SettingsStore> => {
  const shots = readyGuideShots(features);

  if (shots === null) return Effect.void;

  return runChannelGuide(env, { slug: "professions-guide", channelName: "professions", channelOverride: env.DISCORD_PROFESSIONS_CHANNEL_ID, message: guideMessage(shots) }, revision, now, transport);
};
