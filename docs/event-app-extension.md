# Event planning and Google Calendar

The app uses the dungeon-run form. Each event has its own SQLite Durable Object, so capacity and
the waiting list change in one transaction. D1 keeps only the event index. Google sync records and signup presets use
separate D1 tables.

The Discord OAuth application must allow `/events/auth/callback` at the production origin before members can sign in.

## Rules the code must keep

- Old event records keep their prior behavior. Access checks fail closed. A retry never duplicates a Discord or Google event.
- An attendee role must not remove a role held before signup or still needed by another event.
- Calendar sync checks current guild and event-channel access. Stored Google tokens are encrypted and never enter a browser
  response or a log.
- Cleanup keeps a temporary role that staff renamed or whose permissions changed. One event delivery failure never stops
  maintenance for the other events.

## Google Calendar setup (owner)

1. Create a Google OAuth web application for the approved production origin. Register the callback
   `https://tigerteam.gg/events/api/google/callback`. The app asks for calendar event access and read access to the list of
   calendars. Each member connects their own Google account.
2. Keep `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` as Worker secret bindings in Cloudflare. Use the approved credential
   tool. Never put the values in source, CI variables, logs or task records.
3. After both bindings exist, set the repository release variable `TIGER_TEAM_GOOGLE_CALENDAR` to `1`. The release check
   then requires both names and uses strict inheritance. Without it, a normal release needs no Google credentials and the app
   says Google Calendar is not configured.

Stored Google tokens are encrypted with a key derived from `FORM_SECRET`. **Changing `FORM_SECRET` makes every member
connect Google Calendar again.** Disconnect stops local sync at once. If Google cannot finish revocation, the app shows a
pending disconnect and maintenance retries it. Calendar copies already in Google stay after a disconnect.
