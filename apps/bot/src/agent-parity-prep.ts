import type { DiscordFetch } from "@tiger/core/discord";
import type { BotOperation } from "./operation-layer.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Temporal } from "@js-temporal/polyfill";
import { isServingOfficer } from "./domain/members.ts";
import { raidIsHeld, readConfirmedRoster, readRoster } from "./domain/raid-commands.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { chatTool } from "./capabilities/chat-tool.ts";
import {
  markBossReadyAction, postRaidRosterAction, raidPlanAction, RaidPrep,
} from "./capabilities/raid-prep.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { OFFICIAL_CARD_NOTE, proposalLines, publishConfirmedRoster } from "./raid-commands.ts";
import { raidLabel } from "./raid-label.ts";
import type { PrivacyClass } from "./agent-tool-registry.ts";
import { heldViewer, pickRaid, type HeldViewerEnv } from "./agent-parity-shared.ts";
import type { D1Failed } from "./stores/d1.ts";
import { withPrep } from "./stores/preparation-store.ts";
import { RaidViewStore, type AssignmentRow } from "./stores/raid-view-store.ts";

function toAssignment<Text extends string | null>(row: AssignmentRow<Text>) {
  return { assignment: row.role_text, markedReady: row.read_at !== null };
}

type PrepServicesEnv = Parameters<typeof publishConfirmedRoster>[0] & HeldViewerEnv & {
  readonly DISCORD_GUILD_ID: string;
};

interface PrepContext {
  readonly transport: DiscordFetch<BotOperation>;
  readonly requester: string;
  readonly channelId: string;
  readonly now: string;
  readonly onPrivacy?: ((privacy: PrivacyClass | "channel") => void) | undefined;
}

export function prepTools(env: PrepServicesEnv, context: PrepContext): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, channelId, now, transport } = context;
  const actor = { member_id: requester };
  const viewerEffect = heldViewer(env, requester, channelId, transport);

  const services = Context.make(RaidPrep, {
    canPrepare: () => withPrep(store => store.canPrepare(actor)),
    findBoss: (boss, raid) => Effect.gen(function* () {
      const viewer = yield* viewerEffect;

      if (raid === undefined) {
        const found = yield* withPrep(store => store.findOwnBoss(actor, boss, now, viewer));

        if (found !== null && viewer !== "" && (yield* raidIsHeld(found.raid_id))) context.onPrivacy?.("officer");

        return found === null ? null : { raid: found.raid_id, boss: found.boss };
      }

      const visible = yield* pickRaid(now, raid, "next", viewer);

      if (visible === null) return null;
      const row = yield* Effect.flatMap(RaidViewStore, store => store.readBossName(visible.id, boss));

      if (row !== null && viewer !== "" && (yield* raidIsHeld(visible.id))) context.onPrivacy?.("officer");

      return row === null ? null : { raid: visible.id, boss: row };
    }),
    bossPlan: found => Effect.flatMap(
      viewerEffect,
      viewer => Effect.map(
        withPrep(store => store.getBoss(actor, found.raid, found.boss, viewer)),
        details => details === null ? null : { boss: details.boss, thread: details.thread_id === null ? null : `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${details.thread_id}` },
      ),
    ),
    assignment: found => Effect.map(
      Effect.flatMap(RaidViewStore, store => store.readAssignment(found.raid, found.boss, requester)),
      row => row === null ? null : toAssignment(row),
    ),
    raid: id => Effect.gen(function* () {
      const viewer = yield* viewerEffect;
      const found = yield* pickRaid(now, id, "next", viewer);

      if (found !== null && viewer !== "" && (yield* raidIsHeld(found.id))) context.onPrivacy?.("officer");

      return found;
    }),
    label: raidLabel,
    overview: raid => Effect.map(
      Effect.all([
        withPrep(store => store.getBrief(actor, raid)),
        Effect.flatMap(RaidViewStore, store => store.readPrepOverview(raid, requester)),
      ], { concurrency: "unbounded" }),
      ([brief, overview]) => ({
        brief: brief === null ? null : { url: brief.brief_url, sources: brief.doc_links },
        assignments: overview.assignments.map(row => ({ boss: row.boss, ...toAssignment(row) })),
        bosses: overview.bosses,
      }),
    ),
    markReady: found => Effect.flatMap(
      viewerEffect,
      viewer => withPrep(store => store.markReady(actor, found.raid, found.boss, now, viewer)),
    ),
    isHeld: raid => raidIsHeld(raid),
    canReadRoster: raid => {
      const localDate = Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();

      return Effect.map(readRoster(actor, raid.id, localDate), found => found !== null);
    },
    confirmedRoster: raid => Effect.map(
      readConfirmedRoster(raid.id),
      confirmed => confirmed === null ? null : {
        lines: proposalLines(confirmed),
        publishCard: () => Effect.map(publishConfirmedRoster(env, raid, confirmed, now), outcome => OFFICIAL_CARD_NOTE[outcome]),
      },
    ),
    isOfficer: () => isServingOfficer(requester),
  });

  return [
    chatTool(raidPlanAction, services),
    chatTool(markBossReadyAction, services),
    chatTool(postRaidRosterAction, services),
  ];
}
