# Discord relay

Forward only permitted messages, keep member data minimal, and preserve spool sequence order.

## invariants
- Mentions only: Drop unmentioned guild chat and never forward bot or webhook messages.
  over: guild and DM gateway messages
  via: Gateway drops other guild chat, and never sends a bot or webhook message
  because: Unrelated guild messages must not leave the relay.
  kinds: none
- Member fields: Forward only the server nickname and display name of the member.
  over: gateway messages with member metadata
  via: Gateway forwards the server nickname and display name, and nothing else of the member
  because: Extra member fields must not leave the relay.
  kinds: none
- Spool order: Keep the sequence unchanged when spooling fails and reconnect on malformed frames.
  over: spool write failures and invalid gateway frames
  via: failed spooling does not advance the sequence; malformed frames reconnect
  because: Advancing the sequence after a failed write drops messages.
  kinds: none
