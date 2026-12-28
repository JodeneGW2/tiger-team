import * as Effect from "effect/Effect";
import { craftCard, priceCard } from "./auction-house.ts";
import type { BlizzardAhEnv } from "./blizzard-ah-client.ts";
import { AuctionHouse } from "./cartridges/auction-house/service.ts";
import { commandReply, integerOption, stringOption, type CommandContext, type CommandInput } from "./command-context.ts";
import { isActiveMember } from "./domain/members.ts";
import type { BotOperation } from "./operation-layer.ts";
import { type D1Failed } from "./stores/d1.ts";

const AH_NOT_MEMBER = "This command is for active members.";

export interface AhCommandContext {
  readonly env: BlizzardAhEnv;
  readonly transport: CommandContext["transport"];
  readonly now: string;
}

export function handleAhCommand(
  input: CommandInput,
  ctx: AhCommandContext,
): Effect.Effect<Response | null, D1Failed, BotOperation> {
  if (input.name !== "ah") return Effect.succeed(null);

  return Effect.gen(function* () {
    const active = yield* isActiveMember(input.actorId);

    if (!active) return commandReply(AH_NOT_MEMBER);
    const item = stringOption(input, "item")?.trim() ?? "";
    const count = integerOption(input, "count") ?? 1;

    if (item === "") return commandReply("Give an item or recipe name.");
    const auctionHouse = yield* AuctionHouse;

    if (stringOption(input, "mode") === "craft") {
      return commandReply(craftCard(yield* auctionHouse.readCraftCost(ctx.env, ctx.transport, item, count, ctx.now)));
    }

    return commandReply(priceCard(yield* auctionHouse.readPrice(ctx.env, ctx.transport, item, { now: ctx.now }), count));
  });
}
