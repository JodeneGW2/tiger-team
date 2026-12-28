# Discord event app setup

The event app uses one Astro interface and one event store for the website and Discord. The Discord Activity adds its own
sign-in path and does not use the website cookie. A mode value is not proof of a launch: run the live checks below before
you claim one. The mode is `DISCORD_ACTIVITY_MODE` in `apps/bot/prod-vars.ts`. An invalid value resolves to `disabled`.

Use `/events create` in the configured guild to open the app. Do not remove members, create another guild or change
application ownership to work around Discord's Activity limits. Discord limits unverified Activities to servers with fewer
than 25 members. A verified Activity can run in larger servers.

## Developer Portal setup

Do these steps in the Portal with the existing application. Record the result without credentials. The source cannot change
these account settings, and the Edit Current Application API does not enable Activities.

1. Deploy the shared app with the mode `disabled`. The website and the native dungeon form stay available.
2. Confirm the app is verified and the Terms and Privacy URLs are saved.
3. Confirm the root mapping has prefix `/` and target `tigerteam.gg/activity`.
4. Enable Activities for the existing application.
5. Deploy the reviewed production `ready` mode. Synthetic stages keep `disabled`.
6. Run the live checks. Return to `configured` if the launch check fails.

## Live checks

Run them only after an authorized release, with one named test run that you cancel at the end. Do not create duplicate runs
to test retries.

1. `/events create` opens the app, and no request escapes to an unrelated website route.
2. SDK sign-in works. List and Calendar show dungeon and battleground events.
3. A loaded event shows its title and roster before the live read finishes. Closing it during the read is safe.
4. The editor works by keyboard and on a narrow phone view.
5. A run created on one surface shows on the other, with one source card and one thread. Waiting members join that thread.
6. A battleground group-limit change keeps waiting-list order. Dungeon roles stay one tank, one healer and three DPS.
7. With test identities, lost membership and lost channel access clear cached private data. Logout and expiry work, and a
   reconnect never repeats a create or a signup.
8. Cancel the test run. The cancelled state and thread closure show.

Controlled SDK tests support these checks. They do not prove that Discord launched the Activity in the target guild.

## Access rules

- The public shell holds application configuration only, and only it allows Discord framing.
- The server checks the OAuth identity against current guild membership. Protected requests check membership and channel
  access again. Writes also check the proxy Origin and a session-bound CSRF token. Website and Activity credentials never
  substitute for each other.
- The session token stays in memory and expires in at most 30 minutes. The Activity does not start Google OAuth.
