import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PREVIOUS_ROUTES, type PreviousTurn } from "./agent-route.ts";
import { skillOutcome } from "./skill-usage.ts";
import { AgentHintStore } from "./stores/agent-hint-store.ts";
import { BotHistoryStore } from "./stores/bot-history-store.ts";
import { type D1Failed } from "./stores/d1.ts";

const FOLLOWUP_MS = 86_400_000;

export interface FollowupRequest {
  readonly id: string;
  readonly requester: string;
  readonly channel: string;
  readonly now: string;
  readonly reference: string | null;
}

type FollowupStores = AgentHintStore | BotHistoryStore;

const decodeRoute = Schema.decodeUnknownOption(Schema.Literals(PREVIOUS_ROUTES));

export function readPreviousTurn(request: FollowupRequest): Effect.Effect<PreviousTurn | undefined, D1Failed, FollowupStores> {
  if (request.reference === null) return Effect.succeed(undefined);
  const reference = request.reference;
  const since = new Date(Date.parse(request.now) - FOLLOWUP_MS).toISOString();

  return Effect.gen(function* () {
    const hints = yield* AgentHintStore;

    const found = yield* hints.findPreviousRequestIds({
      channel: request.channel,
      requester: request.requester,
      since,
      now: request.now,
      id: request.id,
      reference,
    });

    const [earlier, other] = found;

    if (earlier === undefined || other !== undefined) return undefined;
    const saved = yield* hints.readRouteVerdict(earlier.id);
    const label = decodeRoute(saved ?? undefined);
    const { loaded, stale } = yield* skillOutcome(earlier.id, true, null);

    if (stale || (Option.isNone(label) && loaded.length === 0)) return undefined;

    return { route: Option.isSome(label) ? label.value : null, skills: loaded };
  });
}
