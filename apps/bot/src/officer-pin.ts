import type { DiscordMessagePayload } from "@tiger/core/discord";
import { ACCENT } from "./welcome.ts";

export const OFFICER_PIN_TITLE = "Officers: what's automatic";

export interface OfficerPinChannels {
  readonly welcome: string;
  readonly botLog: string;
  readonly officers: string;
}

const list = (...lines: readonly string[]) => lines.join("\n");

export function officerPinMessage(channels: OfficerPinChannels): DiscordMessagePayload {
  return {
    embeds: [{
      title: OFFICER_PIN_TITLE,
      color: ACCENT,
      fields: [
        {
          name: "Members + roles",
          value: list(
            "• Roles match the roster every 5 min",
            `• Fixes + server changes logged in <#${channels.botLog}>`,
            `• Also in <#${channels.botLog}>: away, late withdraws, leaves, rank changes, AI trouble, failed jobs`,
            "• Don't hand-edit rank/class/duty roles (bot reverts)",
            `• Member leaves Discord → archived, logged in <#${channels.botLog}>`,
            `• Member returns → noted in <#${channels.officers}>`,
            "• No spec → one DM to the member",
          ),
        },
        {
          name: "Site + Discord",
          value: list(
            "• Site roster, seats, open postings: every 5 min",
            `• Seat board in <#${channels.welcome}>: edits itself`,
            "• Patch notes: post themselves",
            `• Funnel report: every week in <#${channels.botLog}> · \`/officer members funnel\` posts one now`,
            `• Survey totals: 1st of the month in <#${channels.officers}>`,
            "• Channel access, new role, new/renamed/moved channel: **@Tiger Team** + the change → Done",
            "• It asks back → reply to it",
            "• Exact picks: `/officer server access` · `/officer server role-create`",
            "• Undo: the button on Done, or **@Tiger Team** undo that",
            "• Member questions: **@Tiger Team**",
          ),
        },
        {
          name: "Raids (from Dec 10)",
          value: list(
            "• Wed/Sun raids: created 3 weeks ahead",
            "• Reminder: 30 min before",
            "• Raid card: 15 min before",
            "• Last pull: 10 min before end",
          ),
        },
        {
          name: "You still do",
          value: list(
            "1. Returning member → `/officer members rank`",
          ),
        },
      ],
    }],
    allowed_mentions: { parse: [] },
  };
}
