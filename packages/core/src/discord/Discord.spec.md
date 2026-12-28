# Discord requests

Respect Discord rate limits, caller deadlines, and post-once delivery guarantees on each request.

## invariants
- Retry limit: Check the latest global delay before sending again.
  over: overlapping rate limits
  via: a waiting request honors an extension of the global limit beyond its deadline
  because: Another request can extend the delay while this one waits.
  kinds: none
- Stream deadline: Keep the timeout after the response headers arrive.
  over: Discord rate limit replies
  via: Discord keeps the deadline while reading a stalled 429 body
  because: A stalled body must not hold the worker past its deadline.
  kinds: none
- No second post: Recover an accepted post after a ledger interruption without posting twice.
  over: interrupted post-once ledger writes
  via: recovers an accepted post after ledger interruption without posting twice
  because: A lost ledger write must not send a second Discord message.
  kinds: none
- Crash before send: Avoid duplicate sends when starting an attempt fails or stops before POST.
  over: failed attempt starts and crashes before POST
  via: beginAttempt failure or crash before POST never issues a duplicate send
  because: An interrupted start must never post twice.
  kinds: none
- Refusal and unknown: Clear the attempt on a definite 4xx refusal and keep it fail-closed on uncertain replies.
  over: 4xx refusals and uncertain HTTP responses
  via: clears attempt on definite 4xx refusal and keeps attempt fail-closed on 408, 429, 500, and malformed ack
  because: An uncertain reply can mean Discord accepted the post.
  kinds: none
- Duplicate marker: Reject duplicate bot-authored markers without picking one or resending.
  over: channel history with two bot messages for one job
  via: rejects duplicate bot-authored markers without choosing one or resending
  because: Choosing one message would hide a duplicate post.
  kinds: none
- Foreign marker: Ignore spoofed markers from other authors and recover only the bot message.
  over: channel history with markers from non-bot authors
  via: ignores spoofed markers from other authors and recovers only the bot-authored message
  because: Another user must not forge a delivery receipt.
  kinds: none
