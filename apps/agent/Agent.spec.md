# Agent runtime

Keep model fallback, skill search, and release drains safe across failures and access boundaries.

## invariants
- No stream replay: Do not replay a stream after it starts and fails.
  over: primary model streams that fail mid-response
  via: a stream that fails after it started is not replayed
  because: Replaying a partial stream duplicates output and breaks caller state.
  kinds: none
- Run deadline: Enforce the run deadline on the private wait, late fallback, and fallback stream.
  over: model calls with an active run deadline
  via: the run deadline limits the private wait, blocks a late fallback and ends the fallback stream
  because: Expired runs must stop instead of continuing model traffic.
  kinds: none
- Member skill access: Hide officer skills from member searches.
  over: skill catalog searches for members and officers
  via: a member search never shows an officer skill
  because: Members must see only member skills.
  kinds: none
- Release drain: Refuse a release drain while tasks or submissions stay active.
  over: Pi release drain checks across namespaces
  via: the release drain refuses active tasks or submissions
  because: Deploying during active work interrupts running tasks.
  kinds: none
