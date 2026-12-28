# Store lifecycles

Keep store SQL transitions aligned with the lifecycle tables and preserve settled admin requests.

## invariants
- Job SQL equals table: Match JobsStore SQL transitions across all six states, attempt guards, and lease expiry.
  over: every JobsStore transition
  via: matches step across all six states, attempt guards, and lease expiry for every JobsStore transition
  because: Job store SQL must match the job lifecycle table.
  kinds: none
- Work order SQL equals table: Match WorkOrderStore SQL transitions across all states, events, actors, and expiry flags.
  over: every WorkOrderStore transition
  via: matches WorkOrderStore SQL transitions across all 6 states, 6 events, 3 actors, and expiry flags
  because: Work order SQL must enforce the lifecycle transitions and actor guards.
  kinds: none
- Admin effect SQL equals table: Match admin effect SQL against stepAdminEffect across all states, done flags, fences, and locks.
  over: admin effect journal and store writes
  via: matches stepAdminEffect against real SQLite across all effect states, done flags, fences, and lock states
  because: Admin effect SQL must enforce the lifecycle fences and locks.
  kinds: none
- Admin request SQL equals table: Match admin request SQL against stepAdminRequest across all states, guards, and cancels.
  over: admin request store transitions
  via: matches stepAdminRequest against real SQLite across all request states, guards, and the cancel trigger
  because: Admin request SQL must match the request lifecycle table and officer guards.
  kinds: none
- Settled admin request stays settled: Keep a failed admin request failed when settleApplied arrives later.
  over: late settleApplied calls after a maintenance failure
  via: fault 1: settleApplied returns not_applied and keeps failed after a maintenance fail
  because: A settled admin request must not change state.
  kinds: none
