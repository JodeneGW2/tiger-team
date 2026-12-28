import * as Effect from "effect/Effect";
import {
  legendaryStartNoticeId,
  runLegendaryOfficerAction,
  type LegendaryActionsStores,
} from "./domain/legendary-actions.ts";
import { signCommandId } from "./command-context.ts";
import { queueChannelMessage, queueDirectMessage } from "./raid-post-queue.ts";
import { DEFAULT_LEGENDARY_CHAIN, type LegendaryOfficerInput, type LegendaryOfficerResult } from "./capabilities/legendary.ts";
import { type D1Failed, tryD1 } from "./stores/d1.ts";
import type { JobsStore } from "./stores/jobs-store.ts";

export interface LegendaryNoticeEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly FORM_SECRET: string;
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_LOOT_STANDINGS_CHANNEL_ID?: string | undefined;
}

function announcementChannel(env: Pick<LegendaryNoticeEnv, "DISCORD_LOOT_STANDINGS_CHANNEL_ID">) {
  return env.DISCORD_LOOT_STANDINGS_CHANNEL_ID?.trim() || null;
}

function refusedOfficerAction(env: LegendaryNoticeEnv, slug: string, input: LegendaryOfficerInput): LegendaryOfficerResult | null {
  if ((input.action === "publish" || input.action === "change" || input.action === "retire" || input.action === "check") && announcementChannel(env) === null) {
    return { text: "Set the loot standings announcement channel first." };
  }

  if (input.action === "publish" && slug === DEFAULT_LEGENDARY_CHAIN) {
    const classes = ["PRIEST", "SHAMAN", "DRUID"];

    if (input.roles.length !== 1 || input.roles[0] !== "healer" || input.classes.length !== classes.length || !classes.every(name => input.classes.includes(name))) {
      return { text: "Publish Taldramir for Priest, Shaman and Druid healer mains only." };
    }
  }

  return null;
}

export function legendaryOfficerAction(
  env: LegendaryNoticeEnv,
  actor: { readonly memberId: string; readonly now: string; readonly key: string },
  slug: string,
  input: LegendaryOfficerInput,
): Effect.Effect<LegendaryOfficerResult, D1Failed, LegendaryActionsStores> {
  const refused = refusedOfficerAction(env, slug, input);

  if (refused !== null) return Effect.succeed(refused);

  return runLegendaryOfficerAction(announcementChannel(env), actor, slug, input);
}

export function sendLegendaryNotices(
  env: LegendaryNoticeEnv,
  result: LegendaryOfficerResult,
  key: string,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> {
  const lootChannel = announcementChannel(env);

  return Effect.gen(function* () {
    if ("dm" in result) {
      const { memberId, text, button, id } = result.dm;
      const customId = yield* tryD1("legendary-commands.signNotice", () => signCommandId("legend", button, String(id), env.FORM_SECRET));

      yield* queueDirectMessage(env, { jobId: `legendary:${button}:${id}`, userId: memberId, fallbackChannelId: null }, {
        content: text, allowed_mentions: { parse: [] },
        components: [{ type: 1, components: [{ type: 2, style: 1, label: "Confirm", custom_id: customId }] }],
      }, now);
    }

    if ("post" in result && lootChannel !== null) {
      yield* queueChannelMessage(env, { jobId: `legendary:post:${key}`, channelId: lootChannel }, { content: result.post, allowed_mentions: { parse: [] } }, now);
    }

    if ("notice" in result && lootChannel !== null) {
      const { id, text, users } = result.notice;
      yield* queueChannelMessage(env, { jobId: legendaryStartNoticeId(id, lootChannel), channelId: lootChannel }, { content: text, allowed_mentions: { parse: [] } }, now);

      for (const memberId of users) {
        yield* queueDirectMessage(env, { jobId: `legendary:activation-dm:${id}:${memberId}`, userId: memberId, fallbackChannelId: null, undelivered: "retry" }, { content: text, allowed_mentions: { parse: [] } }, now);
      }
    }
  });
}
