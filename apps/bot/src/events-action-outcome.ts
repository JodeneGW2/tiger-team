import { InvalidInput } from "./capabilities/contract.ts";
import type { EventActionCause, EventActionFailure, EventActor } from "./events-access.ts";
import type { GuildEvent } from "./events-domain.ts";

type Failure =
  | { readonly outcome: "refused" }
  | { readonly outcome: "unavailable_evidence" }
  | { readonly outcome: "unknown_commit" };

type FailedAction<F extends Failure> =
  | { readonly kind: "invalid"; readonly error: InvalidInput }
  | { readonly kind: "refused"; readonly decision: Extract<F, { readonly outcome: "refused" }> }
  | { readonly kind: "unavailable_evidence"; readonly decision: Extract<F, { readonly outcome: "unavailable_evidence" }>; readonly cause?: EventActionCause }
  | { readonly kind: "unknown_commit"; readonly decision: Extract<F, { readonly outcome: "unknown_commit" }>; readonly cause?: EventActionCause };

export type EventActionOutcome<Output, F extends Failure> =
  | { readonly kind: "applied"; readonly decision: Output; readonly actor: EventActor; readonly event: GuildEvent }
  | FailedAction<F>;

export function failedAction<F extends Failure>(decision: F | InvalidInput, failure?: EventActionFailure): FailedAction<F>;
export function failedAction(decision: Failure | InvalidInput, failure?: EventActionFailure): FailedAction<Failure> {
  if (decision instanceof InvalidInput) return { kind: "invalid", error: decision };

  if (decision.outcome === "refused") return { kind: "refused", decision };

  if (decision.outcome === "unavailable_evidence") return { kind: "unavailable_evidence", decision, ...failure };

  return { kind: "unknown_commit", decision, ...failure };
}
