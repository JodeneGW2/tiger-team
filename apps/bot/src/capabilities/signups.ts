import type { Operation, Operations } from "./contract.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { RaidCommandRecord, RaidRole, SignupOutcome } from "../stores/raid-store.ts";
import type { PreviousSignup } from "../stores/raid-view-store.ts";
import type { JoinRefusal, RaidJoined } from "./events-contracts.ts";

const REFUSALS: Readonly<Record<Exclude<SignupOutcome, "signed" | "withdrawn">, string>> = {
  not_authorized: "Only Raiders, Trials, Reserves, Officers and the GM can sign up. Nothing was changed.",
  not_eligible: "Only Raiders, Trials, Reserves, Officers and the GM can sign up. Nothing was changed.",
  no_character: "No signup was found for that raid, or the character is not one of your active characters. Nothing was changed.",
  role_mismatch: "That role does not match that character. Nothing was changed.",
  raid_missing: "That raid is not available. Nothing was changed.",
  cancelled: "That raid is cancelled. Nothing was changed.",
  closed: "Signups are closed for that raid. The member can ping the Raid Lead in #raid. Nothing was changed.",
  past: "That raid already started or ended. Nothing was changed.",
};

export interface RaidSignupCharacter {
  readonly id: number;
  readonly name: string;
  readonly role: RaidRole | null;
}

export type RaidSignupPlacement = "confirmed" | "waiting";

export type RaidSignupResult =
  | SignupOutcome
  | { readonly outcome: "signed"; readonly placement?: RaidSignupPlacement | undefined }
  | { readonly error: string };

export type ValidRaidJoin =
  | { readonly raid: number; readonly state: "in"; readonly characterId?: number | undefined }
  | { readonly raid: number; readonly state: "out" };

export class RaidSignup extends Context.Service<RaidSignup, {
  readonly raid: (id: number, now: string) => Operation<RaidCommandRecord | undefined>;
  readonly label: (raid: RaidCommandRecord) => string;
  readonly previous: (id: number) => Operation<PreviousSignup | null>;
  readonly hasEvent: (id: number) => Operation<boolean>;
  readonly withdraw: (raid: RaidCommandRecord, now: string, callId: string | undefined) => Operation<RaidSignupResult>;
  readonly character: (id: number | undefined) => Operation<RaidSignupCharacter | null>;
  readonly signup: (raid: RaidCommandRecord, id: number, role: RaidRole, now: string, callId: string | undefined) => Operation<RaidSignupResult>;
}>()("tiger/signups/RaidSignup") {}

export function joinRaid(
  input: ValidRaidJoin,
  now: string,
  callId: string | undefined,
): Operation<RaidJoined, JoinRefusal, Operations | RaidSignup> {
  return Effect.gen(function*() {
    const jobs = yield* RaidSignup;
    const raid = yield* jobs.raid(input.raid, now);

    if (raid === undefined) return yield* Effect.fail({ error: REFUSALS.raid_missing });
    const before = yield* jobs.previous(raid.id);
    const label = jobs.label(raid);

    if (input.state === "out") {
      const nothing = before?.state === "out" || (before === null && raid.is_optional === 1);
      const unchanged: RaidJoined = { outcome: "unchanged", raid: label, message: "The caller has no active signup for that raid. Nothing was changed." };

      if (nothing && !(yield* jobs.hasEvent(raid.id))) return unchanged;
      const outcome = yield* jobs.withdraw(raid, now, callId);

      if (!Predicate.isString(outcome)) {
        if ("error" in outcome) return yield* Effect.fail({ outcome: "refused" as const, error: outcome.error });

        return yield* Effect.fail({ outcome: "refused" as const, error: REFUSALS.closed });
      }

      if (outcome === "no_character" && nothing) return unchanged;

      if (outcome !== "withdrawn") return yield* Effect.fail({ outcome: "refused" as const, error: REFUSALS[outcome === "signed" ? "closed" : outcome] });

      return { outcome: "withdrawn", raid: label, message: "Saved. The caller is away for this raid." };
    }

    const { characterId } = input;
    const character = yield* jobs.character(characterId);

    if (character === null) {
      return yield* Effect.fail({
        error: characterId === undefined
          ? "The caller has no main character. They can add one with /me character set. Nothing was changed."
          : "That is not one of the caller's active characters. Read my_characters and pick an id from it. Nothing was changed.",
      });
    }

    const { name, role } = character;

    if (role === null) return yield* Effect.fail({ error: "That character has no raid role yet. The member sets one with /me character set. Nothing was changed." });

    const same = before?.state === "in" && before.characterId === character.id;

    if (same && before.eventPlace === null && !(yield* jobs.hasEvent(raid.id))) {
      return { outcome: "unchanged", raid: label, character: name, role, message: "The caller is already signed up with this character." };
    }

    const result = yield* jobs.signup(raid, character.id, role, now, callId);

    if (!Predicate.isString(result) && "error" in result) return yield* Effect.fail({ outcome: "refused" as const, error: result.error });

    const outcome = Predicate.isString(result) ? result : result.outcome;
    const placement = Predicate.isString(result) ? undefined : result.placement;

    if (outcome !== "signed") return yield* Effect.fail({ outcome: "refused" as const, error: REFUSALS[outcome === "withdrawn" ? "closed" : outcome] });

    const message = placement === "waiting"
      ? "Saved. The caller is on the waiting list for that raid with this character."
      : "Saved. The caller is confirmed for that raid with this character.";

    const base = {
      outcome: same ? "unchanged" as const : "signed" as const,
      raid: label,
      character: name,
      role,
      previous: before === null ? null : { state: before.state },
      message,
    };

    return placement === undefined ? base : { ...base, placement };
  });
}
