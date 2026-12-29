# Discord standby receiver on Cloudflare

The relay on the dedicated relay VM is the main receiver of Discord Gateway events. When that host, its network or the relay
service is down, mentions, replies and DMs are lost. The standby is a second Gateway session, run by the `DiscordGateway`
Durable Object on Cloudflare, that covers this outage. The flag is `DISCORD_STANDBY` in `apps/bot/prod-vars.ts`. The code is
`apps/bot/src/discord-standby.ts`, `packages/core/src/discord-gateway.ts`, `packages/core/src/relay-ingress.ts` and `apps/relay/src/ingress.ts`. The promises are in
`verify/discord-standby.verify.json`.

No offline test proves that Discord delivers events to two sessions of one bot, or that the Workers runtime keeps the
outbound WebSocket. Only "Live acceptance" proves them.

## What turning it on changes

- A second Gateway session opens for the existing bot token, with the same intents, including message content. The relay's
  daily identify allowance is shared. The standby leaves part of it for the relay (`IDENTIFY_RESERVE`).
- The object receives the same events as the relay and sends each mention or DM to the same handler as the relay.
- The signed route `/hooks/discord-gateway` opens. It uses the same secret as the mention hook. With the flag off it answers
  404 and the object is never created.
- It adds no secret, no D1 migration and no change to an existing Durable Object, queue or Workflow.

## Duplicates are safe

If the relay and the standby both deliver one message, the Worker keeps one request and one answer for that message ID. The
lease and the short hold only save work. They are not needed for correctness. There is no claim of exactly-once processing.

Save before checkpoint: the sequence number never moves ahead of a saved event. A full buffer makes the session close with
4000, and Discord replays the event on resume. The object always closes with 4000, never 1000 or 1001, which end the
session.

## Addon bug reports

The standby sends plain posts from the addon report channel to Sentry when `SENTRY_INCIDENTS_ENABLED` is `true`, and to automated issue triage
otherwise. Sentry gets one issue for each report with cleaned text and the tag `report_key` (the first 24 hex characters of the SHA-256 of the
decimal message ID). The Worker ignores a post with fewer than three words and no attachment. It removes mentions, links, email addresses and long IDs. Text can still contain personal details. With the switch on there is no automated issue triage fallback:
without a usable `SENTRY_DSN` the intake is off, and a failed send is retried by the same rules below. Only mentions of the bot and replies to it also use the normal
Discord queue. Reports have a separate delivery slot and buffer limit. If the report buffer fills, the standby logs
the overflow and refuses new reports (including mentions in the report channel) with `buffer_full` and HTTP 503 on
ingress, without writing a partial row or advancing the cloud sequence. It still merges duplicate reports and accepts
mentions from other channels. The relay has no report setting.

T3 groups matching names for five minutes. Set its webhook replay key to `{{body.delivery_key}}` so it also rejects late retries.
Keep replay protection longer than the 55-minute retry period for direct reports. A Sentry reopen has its own delivery key. This covers a lost response or a restart after automated issue triage accepts a report. HTTP 408 and server errors keep the deadline.
HTTP 429 uses the normal retry period unless a previous send was uncertain. D1 keeps delivery metadata and the author ID for rate limits.
Only the standby buffer holds the report text while it waits.

The incident fixer answers in the report channel with `apps/bot/scripts/reply-to-report.ts`. It sends a `question`, an
`update` or a `fixed` reply once for each report. Send `fixed` only after the deployed version is confirmed.

## Cost and wake-ups

An outbound WebSocket in a Durable Object does not hibernate, so while the receiver is on, the object stays in memory and
Durable Object duration charges accrue. The cost is not measured. Check the account's Durable Object usage after enabling,
and turn the flag off if it is not acceptable. A 30 second alarm and the five-minute maintenance run restart a receiver that was evicted.

## Status without the hook secret

The object copies its status into the `settings` row `discord_standby_status`. Read it with `wrangler d1 execute <database-name> --remote --command "..."` (with
Cloudflare read credentials; the database name is in the Alchemy state of the `prod` stage):

```sql
SELECT updated_at,
  json_extract(value, '$.connected')            AS connected,
  json_extract(value, '$.connection.phase')     AS phase,
  json_extract(value, '$.connection.last_ack_at') AS last_ack_at,
  json_extract(value, '$.received.cloud')       AS cloud_copies,
  json_extract(value, '$.received.local')       AS relay_copies,
  json_extract(value, '$.events.pending')       AS pending,
  json_extract(value, '$.connect.last_close_code') AS last_close_code
FROM settings WHERE key = 'discord_standby_status';
```

The row is a copy. If `updated_at` is older than about two minutes, the object is not running or cannot write D1. Read
`connected` only with a recent `updated_at`. `connection.run_pending` is a running attempt, not a connected receiver.

## Roll back

Fastest first:

- A signed `stop` on `/hooks/discord-gateway` pauses the cloud session now. The buffer still sends what it holds.
- Set `DISCORD_STANDBY` to `"off"` and deploy. The route disappears and the object closes its session at its next alarm.
- Never delete the `DiscordGateway` class or namespace (deletion removes its data), and never rename the class.

Read `docs/recovery.md` ("Durable Objects and Workflows") before a deploy. The plan must show no change to an existing
class.

## Live acceptance

Run it after the deploy with the SELECT above. Set the flag to `"off"` if a step fails.

1. Within 10 minutes: `connected = 1`, `phase = 'ready'`, `last_ack_at` set. If `phase` stays `connecting` or `hello`, the
   runtime did not accept the outbound WebSocket, or Discord refused the session. Read `last_close_code`.
2. A member mentions the bot in a normal channel. Expect one answer, `cloud_copies` up by 1, `pending` back to 0, and one
   `bot_requests` row for the message ID. Repeat once with a DM.
3. With the relay running, the message has one reply, not two.
4. With the GM and access to the VM, stop the relay and send one mention. Expect one answer, `relay_copies` unchanged and
   `cloud_copies` up by 1. Start the relay and send one more.

## Limits

- Events lost before the cloud session connects are lost, as they are for the relay.
- A relay that is alive with a dead Discord session renews its 90-second lease every 30 seconds until its last heartbeat
  answer is older than 60 seconds, so the lease can stay active for up to 150 seconds. While the lease is active, each
  cloud copy still waits at most 3 seconds before it is sent.
- `STANDBY_INGRESS=on` in the relay environment is optional. Without it the old relay keeps posting to the mention hook.
