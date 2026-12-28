---
name: officer-events
description: Officer event steps: publish a draft guild event, post the Organize a run button in #lfg, post the Open events link
tools: publish_run, post_events_launcher
uses: guild_runs
---

# Draft events and the run button (officers and the guild owner)

## When to use
Requests:
- "post the Organize a run button in lfg"

Other likely phrasings: "publish the guild meeting draft", "post the draft events", "put the run button in #lfg", "post the events launcher".

These do what the Publish button of the events page, `/officer events launcher` and its Post button do. The bot checks in D1 that the caller is a current officer or the GM on every call, and checks the live Discord roles again. Posting a new run or guild event is `create_run` (skill `guild-runs`).

## How
Order: `guild_runs` first for a draft, then `publish_run`. `post_events_launcher` needs no read.
- `publish_run({ eventId, version })`: post a draft guild event. Read `guild_runs({ period: "drafts" })` first, and pass the `eventId` and `version` of the draft (`canPublish` is true). The card goes to the event channel and signups open. `published` means it is posted. A repeat is the same success. Dungeon, battleground and raid runs are never drafts.
- `post_events_launcher({ confirm? })`: queue the shared **Organize a run** button and the **Open events** link in #lfg. Every current member can then open the form from the post. Ask the officer to confirm first. A call without `confirm` posts nothing: it checks that one #lfg channel with posting access exists and says so (`preview`). After the officer says yes, call it with `confirm: true` (`queued`). A different call posts a second button, so call it once.
- A refusal means nothing was posted. Say it in one plain line. If #lfg is missing or more than one channel has that name, the officer fixes the channel first.

```js
const drafts = JSON.parse(await tools.guild_runs({ period: "drafts" })).runs ?? [];
const draft = drafts.find(item => /guild meeting/i.test(item.title) && item.canPublish);
if (!draft) return { drafts };
return JSON.parse(await tools.publish_run({ eventId: draft.eventId, version: draft.version }));
```

```js
// Check the target first. Post only after the officer says yes.
const check = JSON.parse(await tools.post_events_launcher({}));
if (check.outcome !== "preview") return check;
return JSON.parse(await tools.post_events_launcher({ confirm: true }));
```

## When not
- A new run, raid or guild event: `create_run` (skill `guild-runs`).
- A member who is not an officer: these tools are not offered. Say it is an officer step.
- The Discord channel and role changes of the server: skill `discord-channels` and the other `discord-` skills.
