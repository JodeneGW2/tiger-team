import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { isActiveMember } from "./domain/members.ts";
import { D1Failed } from "./stores/d1.ts";
import { StrategyStore, mapStrategyError } from "./stores/strategy-store.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { ConfirmedPlans, confirmedStrategy } from "./capabilities/strategy-read.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

const MEMBERS_ONLY = { error: "Only guild members can read the boss strategies." } as const;

export function confirmedStrategyTools(requester: string): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  return [chatTool(confirmedStrategy, Context.make(ConfirmedPlans, {
    refusal: () => Effect.map(isActiveMember(requester), member => member ? null : MEMBERS_ONLY),
    live: () => Effect.flatMap(StrategyStore, store => store.listLive()).pipe(Effect.mapError(mapStrategyError)),
  }))];
}
