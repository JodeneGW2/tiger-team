import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { livePullsEnabled, processLivePullJob, runLivePullMinute, runLivePullWatcher, setLivePulls } from "../../live-pulls.ts";
import { runGoalChecks } from "../../member-goals.ts";
import type { CharacterStore } from "../../stores/character-store.ts";
import { tryD1 } from "../../stores/d1.ts";
import type { MemberGoalStore } from "../../stores/member-goal-store.ts";
import type { PostOnceStore } from "../../stores/post-once-store.ts";
import type { SettingsStore } from "../../stores/settings-store.ts";
import { wclConfig } from "../../warcraftlogs-client.ts";
import { handleWarcraftLogsCommand, prepareWarcraftLogsComponent, type LogCommandStores } from "../../warcraftlogs-commands.ts";
import { discoverReport } from "../../warcraftlogs-link.ts";
import { linkRaidReport } from "../../warcraftlogs-officer.ts";
import { wclRuntime } from "../../warcraftlogs-reads.ts";
import { WarcraftLogs } from "./service.ts";

export type WarcraftLogsLiveStores = LogCommandStores | MemberGoalStore | PostOnceStore | CharacterStore | SettingsStore;

export const WarcraftLogsLive: Layer.Layer<WarcraftLogs, never, WarcraftLogsLiveStores> = Layer.effect(
  WarcraftLogs,
  Effect.map(Effect.context<WarcraftLogsLiveStores>(), services =>
    WarcraftLogs.of({
      status: env => Effect.succeed({ configured: wclConfig(env) !== null }),
      runtime: (env, transport, now, options) => wclRuntime(env, transport, now, options),
      handleCommand: (input, ctx) => Effect.provideContext(handleWarcraftLogsCommand(input, ctx), services),
      handleComponent: (input, ctx) =>
        Effect.flatMap(
          tryD1("warcraftlogs.prepareComponent", () => prepareWarcraftLogsComponent(input, ctx)),
          program => Effect.provideContext(program, services),
        ),
      discoverRaidReport: (env, transport, raid, now) =>
        Effect.provideContext(
          Effect.flatMap(wclRuntime(env, transport, now), rt => discoverReport(rt.client, rt.guildId, raid, now)),
          services,
        ),
      linkRaidReport: request => Effect.provideContext(linkRaidReport(request), services),
      livePullsEnabled: () => Effect.provideContext(livePullsEnabled(), services),
      setLivePulls: (enabled, actor, now) => Effect.provideContext(setLivePulls(enabled, actor, now), services),
      runGoalChecks: (env, now, transport) => Effect.provideContext(runGoalChecks(env, now, transport), services),
      runLivePullWatcher: (env, now, transport) => runLivePullWatcher(env, now, transport),
      runLivePullMinute: (env, now, transport) => runLivePullMinute(env, now, transport),
      processLivePullJob: (job, env, transport, now, onClaim) => processLivePullJob(job, env, transport, now, onClaim),
    }),
  ),
);
