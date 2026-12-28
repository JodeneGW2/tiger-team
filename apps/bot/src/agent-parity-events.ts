import type { D1Failed } from "./stores/d1.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { callKeyOf, officerRefusal } from "./agent-parity-shared.ts";
import type { PrivacyLedger } from "./privacy-ledger.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import {
  EventsLauncher,
  FunnelReport,
  postEventsLauncherAction,
  postFunnelReportAction,
  ProfessionReminder,
  professionReminderAction,
} from "./capabilities/event-posts.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { eventChannels, loadEventActor, type EventMemberEnv } from "./events-access.ts";
import { dungeonLauncherTarget, queueDungeonLauncher } from "./events.ts";
import { postFunnelReportNow } from "./funnel-command.ts";
import { REMINDER_TEXT } from "./profession-reminder.ts";
import { queueProfessionPreview } from "./raid-commands.ts";
import { queueReminderPost } from "./professions.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";

export function eventOfficerTools(
  env: EventMemberEnv & Partial<Pick<RaidJobEnv, "JOBS" | "PUBLIC_SITE_ORIGIN">> & { readonly DISCORD_BOT_LOG_CHANNEL_ID?: string | undefined },
  transport: DiscordFetch<BotOperation>,
  context: { readonly requester: string; readonly requestId: string; readonly now: string; readonly ledger: PrivacyLedger },
): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, requestId, now, ledger } = context;

  const member = () => Effect.map(loadEventActor(env, transport, requester), actor => actor instanceof Response ? null : actor);

  const officers = { member, refusal: () => officerRefusal(requester) };
  const { JOBS, PUBLIC_SITE_ORIGIN } = env;
  const reminders = JOBS === undefined ? null : { JOBS, DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN, FORM_SECRET: env.FORM_SECRET };

  return [
    chatTool(postEventsLauncherAction, JOBS === undefined || !PUBLIC_SITE_ORIGIN
      ? Context.make(EventsLauncher, null)
      : call => Context.make(EventsLauncher, {
        ...officers,
        callKey: callKeyOf(requestId, call),
        target: actor => Effect.orDie(dungeonLauncherTarget(env, transport, actor)),
        queue: (actor, key) => queueDungeonLauncher({ ...env, JOBS, PUBLIC_SITE_ORIGIN }, transport, actor, key, now),
      })),
    chatTool(postFunnelReportAction, JOBS === undefined
      ? Context.make(FunnelReport, null)
      : call => Context.make(FunnelReport, {
        ...officers,
        callKey: callKeyOf(requestId, call),
        queue: key => postFunnelReportNow({ JOBS, DISCORD_BOT_LOG_CHANNEL_ID: env.DISCORD_BOT_LOG_CHANNEL_ID }, requester, key, now),
      })),
    chatTool(professionReminderAction, reminders === null
      ? Context.make(ProfessionReminder, null)
      : call => Context.make(ProfessionReminder, {
        ...officers,
        callKey: callKeyOf(requestId, call),
        draft: REMINDER_TEXT,
        canPost: (actor, id) => Effect.orDie(Effect.map(eventChannels(env, transport, actor, "manage"), channels => channels.some(item => item.id === id))),
        leaks: text => ledger.officerLeaks(text),
        preview: (text, key) => queueProfessionPreview(reminders, key, requester, text, now),
        post: (channel, text, key) => queueReminderPost(reminders, key, channel, text, now),
      })),
  ];
}
