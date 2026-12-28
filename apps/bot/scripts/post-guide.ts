import * as Schema from "effect/Schema";
import type { DiscordMessagePayload } from "@tiger/core/discord";
import { GUIDE_TITLE, guideMessage, RETIRED_GUIDE_TITLES } from "../src/guide.ts";
import { OFFICER_PIN_TITLE, officerPinMessage } from "../src/officer-pin.ts";
import { WELCOME_TITLE, welcomeMessage } from "../src/welcome.ts";
import { PROD_VARS } from "../prod-vars.ts";

const API = "https://discord.com/api/v10";

export interface ChannelPlan {
  readonly title: string;
  readonly payload: () => DiscordMessagePayload;
  readonly keepContent?: boolean;
  readonly retired: ReadonlySet<string>;
}

export const WELCOME_PLAN: ChannelPlan = {
  title: WELCOME_TITLE, payload: welcomeMessage, keepContent: true,
  retired: new Set([GUIDE_TITLE, ...RETIRED_GUIDE_TITLES, "How to use the Tiger Team bot"]),
};

export const GUIDE_PLAN: ChannelPlan = {
  title: GUIDE_TITLE, payload: guideMessage,
  retired: new Set(RETIRED_GUIDE_TITLES),
};

export const OFFICER_PLAN: ChannelPlan = {
  title: OFFICER_PIN_TITLE,
  payload: () => officerPinMessage({ welcome: PROD_VARS.DISCORD_APPLY_CHANNEL_ID, botLog: PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID, officers: PROD_VARS.DISCORD_OFFICERS_CHANNEL_ID }),
  retired: new Set(),
};

const messageSchema = Schema.Struct({
  id: Schema.String,
  content: Schema.optional(Schema.String),
  pinned: Schema.optional(Schema.Boolean),
  author: Schema.optional(Schema.Struct({ id: Schema.String, bot: Schema.optional(Schema.Boolean) })),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ title: Schema.optional(Schema.String) }))),
});

type ChannelMessage = typeof messageSchema.Type;

const pinsSchema = Schema.Union([Schema.Array(messageSchema), Schema.Struct({ items: Schema.Array(Schema.Struct({ message: messageSchema })) })]);

const decodeMessage = Schema.decodeUnknownSync(messageSchema);

const decodeMessages = Schema.decodeUnknownSync(Schema.Array(messageSchema));

const decodePins = Schema.decodeUnknownSync(pinsSchema);

export type WelcomeResult = "posted" | "updated" | "missing";

async function discord(fetcher: typeof fetch, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: DiscordMessagePayload): Promise<Response> {
  const init: RequestInit = body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const response = await fetcher(`${API}${path}`, init);

  if (!response.ok) throw new Error(`Discord ${method} ${path.replace(/\d{15,}/gu, ":id")} failed with status ${response.status}`);

  return response;
}

function titleOf(message: ChannelMessage): string | undefined {
  return message.author?.bot === true ? message.embeds?.[0]?.title : undefined;
}

function older(left: string, right: string): boolean {
  return BigInt(left) < BigInt(right);
}

export async function syncChannel(fetcher: typeof fetch, channelId: string, plan: ChannelPlan): Promise<WelcomeResult> {
  const latest = decodeMessages(await (await discord(fetcher, "GET", `/channels/${channelId}/messages?limit=50`)).json());
  const pins = decodePins(await (await discord(fetcher, "GET", `/channels/${channelId}/pins`)).json());
  const pinned = "items" in pins ? pins.items.map(item => item.message) : pins;
  const recent = [...latest, ...pinned.filter(pin => !latest.some(message => message.id === pin.id))].sort((left, right) => older(left.id, right.id) ? 1 : -1);

  for (const message of recent) {
    const title = titleOf(message);

    if (title !== undefined && plan.retired.has(title)) await discord(fetcher, "DELETE", `/channels/${channelId}/messages/${message.id}`);
  }

  const found = recent.find(message => titleOf(message) === plan.title);

  if (!found && plan.keepContent) return "missing";
  const payload = plan.keepContent ? { ...plan.payload(), content: found?.content ?? "" } : plan.payload();

  const response = found
    ? await discord(fetcher, "PATCH", `/channels/${channelId}/messages/${found.id}`, payload)
    : await discord(fetcher, "POST", `/channels/${channelId}/messages`, payload);

  const message = decodeMessage(await response.json());

  if (message.pinned !== true) await discord(fetcher, "PUT", `/channels/${channelId}/messages/pins/${message.id}`);

  return found ? "updated" : "posted";
}

if (import.meta.main) {
  try {
    const welcome = await syncChannel(fetch, PROD_VARS.DISCORD_APPLY_CHANNEL_ID, WELCOME_PLAN);

    console.log(welcome === "missing" ? "No welcome in #welcome: the bot's maintenance creates it with the seat board." : `Welcome ${welcome} and pinned in #welcome.`);
    console.log(`Member guide ${await syncChannel(fetch, PROD_VARS.DISCORD_RAID_CHANNEL_ID, GUIDE_PLAN)} and pinned in #raid.`);
    console.log(`Officer pin ${await syncChannel(fetch, PROD_VARS.DISCORD_OFFICERS_CHANNEL_ID, OFFICER_PLAN)} and pinned in #officers.`);
  } catch {
    console.error("The welcome messages could not be posted.");
    process.exitCode = 1;
  }
}
