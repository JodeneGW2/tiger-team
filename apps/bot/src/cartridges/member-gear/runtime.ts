import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { chatTool } from "../../capabilities/chat-tool.ts";
import { RequestTime, type Operation } from "../../capabilities/contract.ts";
import { isActiveMember } from "../../domain/members.ts";
import type { BotOperation } from "../../operation-layer.ts";
import { CharacterGearStore } from "../../stores/character-gear-store.ts";
import type { D1Failed } from "../../stores/d1.ts";
import { defineCartridgeRuntime } from "../types.ts";
import { MemberGearAccess, memberGear, memberGearCartridge, type GearReads } from "./definition.ts";

const memberReads = (requester: string): Operation<GearReads | null> =>
  Effect.gen(function* () {
    if (!(yield* isActiveMember(requester))) return null;

    return {
      characters: name => Effect.flatMap(CharacterGearStore, store => store.findActive(name)),
      gear: characterId => Effect.flatMap(CharacterGearStore, store => store.read(characterId)),
    };
  });

export const memberGearTool = (requester: string, now: string): ReadOnlyTextTool<Error | D1Failed, BotOperation> =>
  chatTool(memberGear, Context.make(MemberGearAccess, { memberReads: () => memberReads(requester) }).pipe(Context.add(RequestTime, { now })));

export const memberGearRuntime = defineCartridgeRuntime({
  id: memberGearCartridge.id,
  audience: memberGearCartridge.audience,
  placement: memberGearCartridge.placement,
  buildTools: ({ requester, now }: { readonly requester: string; readonly now: string }) => [memberGearTool(requester, now)],
});
