# Lifecycle tables

Keep static lifecycle tables aligned with xstate/fsm transitions, card writes, and signup discharge SQL.

## invariants
- Table equals machine: Match xstate/fsm transitions for every state and event of a static table.
  over: static lifecycle tables
  via: matches xstate/fsm machine.transition for every state and event of a static table
  because: Derived SQL helpers and runtime checks must agree on every transition.
  kinds: none
- Card writes: Match event card writes across every delivery event.
  over: event delivery card transitions
  via: matches cardWrites across attemptStarted, refused, noAnswer, officerReposts, officerConfirmed, answered, recovered, and gone
  because: Event cards must follow the declared delivery states.
  kinds: none
- Signup discharge: Match signup obligation discharge and SQL against the pure decision across all row states.
  over: absent, pending, and discharged signup obligations
  via: matches dischargeSignupObligation against dischargeDecision and exact SQL across all row states
  because: Discharge SQL must match the lifecycle decision for every row state.
  kinds: none
