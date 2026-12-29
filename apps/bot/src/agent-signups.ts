import type { BotOperation } from "./operation-layer.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import { sha256Hex } from "@tiger/core/crypto";
import { resolveCommandRaids } from "./domain/raid-commands.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { RaidSignup } from "./capabilities/signups.ts";
import { callIdOrNew } from "./capabilities/tool-call.ts";
import { raidEventId } from "./events-raid-record.ts";
import { applyRaidSignup, applyRaidWithdrawal, type RaidSignupInteraction, type RaidSignupServicesEnv } from "./raid-event-signup.ts";
import { logLateWithdrawal, mainCharacter, ownCharacter, parseRaidRole } from "./raid-commands.ts";
import { raidLabel } from "./raid-label.ts";
import { tryD1 } from "./stores/d1.ts";
import { RaidViewStore } from "./stores/raid-view-store.ts";

interface RaidSignupContext {
  readonly requester: string;
  readonly requestId: string;
}

export function raidSignupService(
  env: RaidSignupServicesEnv,
  transport: DiscordFetch<BotOperation>,
  context: RaidSignupContext
): RaidSignup["Service"] {
  const { requester, requestId } = context;

  function interaction(callId: string | undefined): RaidSignupInteraction {
    return { source: "chat", id: JSON.stringify([requestId, callIdOrNew(callId)]) };
  }

  return {
    raid: (id, now) => Effect.map(resolveCommandRaids(String(id), now, GUILD_TIME_ZONE), raids => raids[0]),
    label: raidLabel,
    previous: id => Effect.flatMap(RaidViewStore, store => store.readPreviousSignup(id, requester)),
    hasEvent: id => Effect.map(raidEventId(id), found => found !== null),
    withdraw: (raid, now, callId) => Effect.gen(function* () {
      const key = interaction(callId);
      const result = yield* applyRaidWithdrawal(env, transport, requester, raid, now, "chat", { kind: "interaction", interaction: key });

      if (result.kind !== "outcome") return { error: result.error };

      if (result.outcome === "withdrawn" && !result.replayed) {
        const digest = yield* tryD1("agent-signups.sha256Hex", () => sha256Hex(key.id));

        yield* logLateWithdrawal(raid, requester, digest, now);
      }

      return result.outcome;
    }),
    character: id => Effect.map(
      id === undefined ? mainCharacter(requester) : ownCharacter(requester, String(id)),
      character => character === null ? null : { id: character.id, name: `${character.first_name} ${character.last_name}`, role: parseRaidRole(character.role) },
    ),
    signup: (raid, id, role, now, callId) => Effect.map(
      applyRaidSignup(env, transport, requester, raid, { id, role }, now, { kind: "interaction", interaction: interaction(callId) }),
      result => result.kind !== "outcome"
        ? { error: result.error }
        : result.outcome === "signed"
          ? { outcome: "signed" as const, placement: result.placement }
          : result.outcome,
    ),
  };
}

