import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { runAwayFile, wakeEventObjects } from "./away-file-action.ts";
import { myTimeOffTool } from "./away-list-action.ts";
import { projectAwayFiled } from "./away-notice.ts";
import { runAwayRemove, type AwayRemoveActionOutcome } from "./away-remove-action.ts";
import { projectAwayFileTool } from "./capabilities/away-file.ts";
import { projectAwayRemoveOutcome, projectAwayRemoveTool, type RemoveMyTimeOffWireReply } from "./capabilities/away-remove.ts";
import { AWAY_REMOVE_INVALID_MESSAGE } from "./capabilities/away.ts";
import type { EventNamespace } from "./events-object.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { BotLogStore } from "./stores/bot-log-store.ts";
import type { MemberCommandStore } from "./stores/member-command-store.ts";

function projectRemoveReply(result: AwayRemoveActionOutcome): RemoveMyTimeOffWireReply {
  return Match.value(result).pipe(
    Match.discriminatorsExhaustive("kind")({
      applied: current => projectAwayRemoveOutcome(current.decision.outcome),
      refused: current => projectAwayRemoveOutcome(current.decision.reason),
      invalid: () => ({ error: AWAY_REMOVE_INVALID_MESSAGE }),
      unavailable_evidence: current => ({ error: current.decision.message }),
      unknown_commit: current => {
        const raw = current.cause?.cause;

        throw raw !== undefined ? raw : new Error(current.decision.message);
      },
    }),
  );
}

export function awayTools(
  context: { readonly requester: string; readonly now: string; readonly eventObjects?: EventNamespace | undefined },
): ReadOnlyTextTool<Error, MemberCommandStore | BotLogStore>[] {
  const { requester, now, eventObjects } = context;

  return [
    myTimeOffTool(requester, now),
    projectAwayFileTool(input => Effect.map(runAwayFile({
      memberId: requester,
      source: "chat",
      now,
      wakeAwayEvents: wakeEventObjects(eventObjects),
    }, input), projectAwayFiled)),
    projectAwayRemoveTool(input => Effect.map(runAwayRemove({ memberId: requester, source: "chat" }, input), projectRemoveReply)),
  ];
}
