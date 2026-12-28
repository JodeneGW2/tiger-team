import * as Effect from "effect/Effect";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import {
  ADDON_LINK_REFUSAL,
  assignHeldEvents,
  HELD_REFUSALS,
  heldReply,
  linkReply,
  unlinkReply,
  type AddonCommandServicesContext,
  type AssignHeldStores,
} from "./addon-ops.ts";
import { commandReply, stringOption, type CommandInput } from "./command-context.ts";
import { heldEvents, issueLinkCode, revokeDevices } from "./domain/addon-sync.ts";
import { resolveCommandRaids } from "./domain/raid-commands.ts";
import { raidLabel } from "./raid-label.ts";
import { AddonStore } from "./stores/addon-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { RaidStore } from "./stores/raid-store.ts";

export type AddonCommandStores = AssignHeldStores | RaidStore;

export function handleAddonCommand(input: CommandInput, ctx: AddonCommandServicesContext): Effect.Effect<Response | null, D1Failed, AddonCommandStores> {
  const action = input.path[1];

  if (action === "held") return handleHeld(input, ctx);

  if (action !== "link" && action !== "unlink") return Effect.succeed(null);

  if (action === "link") {
    return Effect.map(issueLinkCode(input.actorId, ctx.now), issued =>
      commandReply(issued.outcome === "ok" ? linkReply(issued.code) : ADDON_LINK_REFUSAL),
    );
  }

  return Effect.gen(function* () {
    const officer = yield* Effect.flatMap(AddonStore, store => store.isActiveOfficer(input.actorId));

    if (!officer) return commandReply(ADDON_LINK_REFUSAL);

    return commandReply(unlinkReply(yield* revokeDevices(input.actorId, ctx.now)));
  });
}

function handleHeld(input: CommandInput, ctx: AddonCommandServicesContext): Effect.Effect<Response, D1Failed, AddonCommandStores> {
  return Effect.gen(function* () {
    const officer = yield* Effect.flatMap(AddonStore, store => store.isActiveOfficer(input.actorId));

    if (!officer) return commandReply(ADDON_LINK_REFUSAL);
    const selector = stringOption(input, "raid");
    const uploader = stringOption(input, "uploader");

    if (selector === undefined) return commandReply(heldReply(yield* heldEvents(input.actorId)));

    if (!/^\d+$/u.test(selector.trim())) return commandReply(HELD_REFUSALS.bad_raid);
    const raid = (yield* resolveCommandRaids(selector.trim(), ctx.now, GUILD_TIME_ZONE, input.actorId))[0];

    if (raid === undefined) return commandReply(HELD_REFUSALS.no_raid);

    return commandReply((yield* assignHeldEvents(ctx, input.actorId, raid.id, raidLabel(raid), uploader)).text);
  });
}
