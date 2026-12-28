import * as Effect from "effect/Effect";
import { isSeatRole } from "@tiger/core/seat-board";
import { commandReply, stringOption, type CommandInput } from "./command-context.ts";
import { isServingOfficer } from "./domain/members.ts";
import { CLASS_NAMES, ROW_NAMES } from "./seat-board-message.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { SeatsStore } from "./stores/seats-store.ts";
import { parseClassOption } from "./stores/seat-class-text.ts";

export const SEATS_INVALID = "Enter one or more class names, separated by commas: Warrior, Paladin, Hunter, Rogue, Priest, Shaman, Mage, Warlock, Druid.";

export const SEATS_FORBIDDEN = "Only officers and the GM can change the classes we take.";

export const SEATS_SAVE_FAILED = "The class list was not saved. Try again.";

export interface SeatsCommandEffectContext {
  readonly env: { readonly SEAT_CLASSES_JSON?: string | undefined };
  readonly now: string;
}

export const handleSeatsCommand = (
  input: CommandInput,
  context: SeatsCommandEffectContext,
): Effect.Effect<Response, never, MembershipStore | SeatsStore> => {
  const role = stringOption(input, "role");
  const classes = parseClassOption(stringOption(input, "classes") ?? "");

  if (!isSeatRole(role) || classes === null) return Effect.succeed(commandReply(SEATS_INVALID));

  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(input.actorId))) return commandReply(SEATS_FORBIDDEN);
    const seats = yield* SeatsStore;
    yield* seats.saveSeatClasses({ role, classes, actorId: input.actorId, now: context.now });
    const effective = yield* seats.readSeatClasses(context.env.SEAT_CLASSES_JSON);

    return commandReply(`${ROW_NAMES[role]}: we take ${effective.classes[role].map(slug => CLASS_NAMES[slug]).join(", ")}. Saved.`);
  }).pipe(Effect.catch(() => Effect.succeed(commandReply(SEATS_SAVE_FAILED))));
};
