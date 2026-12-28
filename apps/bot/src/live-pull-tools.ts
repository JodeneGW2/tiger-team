import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { bossKey, strategyToEditText } from "@tiger/core/boss-strategy";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { BotOperation } from "./operation-layer.ts";
import { LivePull, liveNightReads, livePullReads, type LiveReads } from "./capabilities/live-pull.ts";
import { LIVE_QUERY_CALLS } from "./capabilities/warcraftlogs-query.ts";
import { D1Failed } from "./stores/d1.ts";
import { StrategyStore, mapStrategyError } from "./stores/strategy-store.ts";
import { wclQueryTool } from "./warcraftlogs-query.ts";
import { readEventRows, readTableRows } from "./warcraftlogs-explore.ts";
import { readCooldownTimeline, readDeathRecaps, readIntake, readNightTrend } from "./warcraftlogs-live.ts";
import { readPublicKills } from "./warcraftlogs-public-kills.ts";
import { readPullComparison } from "./warcraftlogs-pull-compare.ts";
import { failureRead, isRefusal, loadRaidReport, plain, readComparison, readPull, type WclRuntime } from "./warcraftlogs-reads.ts";

function readLiveStrategy(key: string) {
  return Effect.flatMap(StrategyStore, store => store.readLive(key)).pipe(
    Effect.mapError(mapStrategyError),
  );
}

const NO_START = new Date(0).toISOString();

function liveReads(rt: WclRuntime<BotOperation>, raidId: number, target: number, since: string): LiveReads {
  return {
    target,
    pull: fight => readPull(rt, raidId, fight),
    intake: fight => readIntake(rt, raidId, fight),
    deaths: fight => readDeathRecaps(rt, raidId, fight),
    cooldowns: fight => readCooldownTimeline(rt, raidId, fight),
    trend: boss => readNightTrend(rt, raidId, boss),
    pulls: fight => readPullComparison(rt, raidId, fight),
    publicKills: boss => readPublicKills(rt, raidId, boss, since),
    baseline: (baseline, fight) => readComparison(rt, raidId, baseline, fight),
    table: (fight, input) => readTableRows(rt, raidId, fight, input),
    events: (fight, input) => readEventRows(rt, raidId, fight, input),
    bossName: (fight, boss) => Effect.map(loadRaidReport(rt, raidId), loaded =>
      isRefusal(loaded) ? { status: loaded.status, message: loaded.message } : { name: plain(boss ?? loaded.meta.fights?.find(item => item.id === fight)?.name ?? "", 60) }),
    strategy: name => Effect.map(readLiveStrategy(bossKey(name)), found => found === null ? null : { boss: found.strategy.boss, text: strategyToEditText(found.strategy) }),
  };
}

type LiveTool = ReadOnlyTextTool<Error | D1Failed, BotOperation>;

export function livePullTools(rt: WclRuntime<BotOperation>, raidId: number, target: number): LiveTool[] {
  const services = Context.make(LivePull, liveReads(rt, raidId, target, NO_START));

  const query = wclQueryTool(
    rt,
    codes => Effect.succeed(codes.every(code => code === rt.pinned) ? { ok: true as const, names: new Map<string, string>(), reload: null } : { ok: false as const, message: "This analysis reads its own report only. Nothing was read." }),
    undefined,
    LIVE_QUERY_CALLS,
  );

  return whenEnabled(rt, [...livePullReads.map(read => read.project(services)), query]);
}

function whenEnabled(rt: WclRuntime<BotOperation>, tools: LiveTool[]): LiveTool[] {
  return rt.client === null ? tools.map(tool => ({ ...tool, run: () => Effect.succeed(JSON.stringify({ status: "disabled", message: failureRead("disabled", null).message })) })) : tools;
}

export function liveNightTools(rt: WclRuntime<BotOperation>, raidId: number, target: number, since: string): LiveTool[] {
  const services = Context.make(LivePull, liveReads(rt, raidId, target, since));

  return whenEnabled(rt, liveNightReads.map(read => read.project(services)));
}
