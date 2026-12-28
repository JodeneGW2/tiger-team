import type { DiscordMessagePayload } from "@tiger/core/discord";
import { signCommandId } from "./command-context.ts";

export const PLAN_BUTTON = "Set character plans";

export const REMINDER_TEXT = [
  "Settle the class and spec for each of your characters in WoW Forever. Use `/me character set` to edit those details. Then record their profession plans. Select up to two primary professions, or Undecided, and your secondary professions.",
  `State whether your plan is tentative or confirmed and whether you can change it to help guild coverage. Press **${PLAN_BUTTON}** below, or use \`/me professions\`. You can edit the plan at any time.`,
].join("\n");


export async function reminderMessage(secret: string, text = REMINDER_TEXT): Promise<DiscordMessagePayload> {
  return {
    content: text,
    components: [{ type: 1, components: [{ type: 2, style: 1, label: PLAN_BUTTON, custom_id: await signCommandId("professions", "open", "plans", secret) }] }],
    allowed_mentions: { parse: [] },
  };
}


export async function professionPreviewMessage(secret: string, text: string): Promise<DiscordMessagePayload> {
  const notice = "**DM preview:** The button opens the real profession form. You can view it without submitting. Submitting saves only your own character plan.";

  return reminderMessage(secret, `${notice}\n\n${text}`);
}
