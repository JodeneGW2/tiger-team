import * as Schema from "effect/Schema";

export const SIGNUP_OBLIGATION_PENDING = "pending";

export const SIGNUP_OBLIGATION_DISCHARGED = "discharged";

export const SignupObligationState = Schema.Literals([
  SIGNUP_OBLIGATION_PENDING,
  SIGNUP_OBLIGATION_DISCHARGED,
]);

export type SignupObligationStatus = typeof SignupObligationState.Type;

export const DischargedWithdrawalOutcomeSchema = Schema.Literals([
  "released",
  "unchanged",
]);

export type DischargedWithdrawalOutcome = typeof DischargedWithdrawalOutcomeSchema.Type;

export type WithdrawalOutcome = DischargedWithdrawalOutcome | "pending";

export interface SignupObligationRow {
  readonly status: SignupObligationStatus;
  readonly hadPlace: boolean;
  readonly keepOutcome: boolean;
}

export type DischargeDecision =
  | { readonly action: "noop"; readonly outcome: null }
  | {
    readonly action: "keep";
    readonly nextStatus: typeof SIGNUP_OBLIGATION_DISCHARGED;
    readonly outcome: DischargedWithdrawalOutcome;
  }
  | {
    readonly action: "delete";
    readonly outcome: DischargedWithdrawalOutcome;
  };

export function withdrawalOutcomeOf(
  status: SignupObligationStatus | null,
  outcome: DischargedWithdrawalOutcome | null,
  hadPlace: boolean | null,
): WithdrawalOutcome | undefined {
  if (status === null) return undefined;

  if (status === SIGNUP_OBLIGATION_DISCHARGED) {
    if (outcome !== null) return outcome;

    return hadPlace === true ? "released" : "unchanged";
  }

  return hadPlace === true ? "released" : "pending";
}

export function dischargeDecision(
  row: SignupObligationRow | null,
  released: boolean,
): DischargeDecision {
  if (row === null || row.status !== SIGNUP_OBLIGATION_PENDING) {
    return { action: "noop", outcome: null };
  }

  const outcome: DischargedWithdrawalOutcome = row.hadPlace || released ? "released" : "unchanged";

  if (row.keepOutcome) {
    return {
      action: "keep",
      nextStatus: SIGNUP_OBLIGATION_DISCHARGED,
      outcome,
    };
  }

  return {
    action: "delete",
    outcome,
  };
}
