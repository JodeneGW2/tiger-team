# UI cards

Keep shared card schemas strict on text and fields.

## invariants
- Card text: Trim Discord card input and reject extra keys, mentions, fences, and newlines.
  over: Discord card payloads
  via: discordCards trims input and rejects extra keys, mentions, fences, and newlines
  because: Unsafe card text can trigger mentions or break Discord layout.
  kinds: none
