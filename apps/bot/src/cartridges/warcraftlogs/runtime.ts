import * as Effect from "effect/Effect";
import { warcraftLogsOfficerTools, warcraftLogsSearchTools, warcraftLogsTools } from "../../agent-warcraftlogs.ts";
import type { CartridgeRuntimeRequest } from "../../cartridges-runtime.ts";
import type { LinkRequest } from "../../warcraftlogs-officer.ts";
import { defineCartridgeRuntime } from "../types.ts";
import { warcraftlogsCartridge, warcraftlogsOfficerCartridge } from "./definition.ts";
import { WarcraftLogs } from "./service.ts";

export const warcraftlogsRuntime = defineCartridgeRuntime({
  id: warcraftlogsCartridge.id,
  audience: warcraftlogsCartridge.audience,
  placement: warcraftlogsCartridge.placement,
  buildTools: ({ env, transport, row, parts, id, requester, channel, now }: CartridgeRuntimeRequest) => {
    const runtime = () => Effect.flatMap(WarcraftLogs, service => service.runtime(env, transport, now));

    return [
      ...warcraftLogsTools(env, transport, { requester, channelId: channel, now, onPrivacy: parts.onPrivacy, runtime }),
      ...warcraftLogsSearchTools(env, transport, { requester, requestId: id, channelId: channel, now, requestText: row.request_text, onPrivacy: parts.onPrivacy, runtime }),
    ];
  },
});

export const warcraftlogsOfficerRuntime = defineCartridgeRuntime({
  id: warcraftlogsOfficerCartridge.id,
  audience: warcraftlogsOfficerCartridge.audience,
  placement: warcraftlogsOfficerCartridge.placement,
  buildTools: ({ env, transport, requester, channel, now }: CartridgeRuntimeRequest) => {
    const linkReport = (request: LinkRequest) => Effect.flatMap(WarcraftLogs, service => service.linkRaidReport(request));
    const configured = () => Effect.map(Effect.flatMap(WarcraftLogs, service => service.status(env)), status => status.configured);

    const livePulls = {
      enabled: () => Effect.flatMap(WarcraftLogs, service => service.livePullsEnabled()),
      set: (enabled: boolean) => Effect.flatMap(WarcraftLogs, service => service.setLivePulls(enabled, requester, now)),
    };

    return warcraftLogsOfficerTools(env, transport, { requester, channelId: channel, now, linkReport, configured, livePulls });
  },
});
