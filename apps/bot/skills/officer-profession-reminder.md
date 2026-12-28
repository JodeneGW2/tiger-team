---
name: officer-profession-reminder
description: Officer profession reminder: send yourself a DM preview, post the reminder in a channel, post it with the Set character plans button
tools: profession_reminder
uses: list_channels
---

# The profession reminder (officers and the GM)

## When to use
Requests:
- "send me a preview of the profession reminder"

Other likely phrasings: "post the profession reminder in #general", "remind everyone to set their character professions".

These do what `/officer professions preview` and `/officer professions post` do. The reminder has a **Set character plans** button that opens the profession plan form of each member. Each member saves only their own plan. The bot checks in D1 that the caller is a current officer or the GM on every call. The profession totals are `guild_professions` (skill `guild-professions`), which any current guild member can use in a DM or a guild channel.

## How
Order: `profession_reminder` with action preview first when the officer wants to see it, then `list_channels` for the channel id, then `profession_reminder` with action post.
- `profession_reminder({ action: "preview", text? })`: queue a DM of the reminder to the caller. Give `text` (1 to 1800 characters) for the officer's own words, or leave it out for the saved draft. The button in the DM opens the real form. `queued` means that the DM is queued. Delivery is not confirmed yet, so do not say that it arrived.
- `profession_reminder({ action: "post", channel, text?, confirm? })`: post the reminder in a channel. `channel` is the channel id from `list_channels`, and the bot and the officer must both be able to post in it. A call without `confirm` posts nothing: it returns the text and the channel (`preview`). Show the text to the officer and ask them to confirm. After they say yes, call it again with `confirm: true` (`queued`). One call posts once.
- Do not put officer records in `text`. The reminder is public in the channel, and the tool refuses a name or copied text from officer records that you read in this chat.

```js
return JSON.parse(await tools.profession_reminder({ action: "preview" }));
```

```js
// Post only after the officer saw the text and said yes.
const channels = JSON.parse(await tools.list_channels({}));
const check = JSON.parse(await tools.profession_reminder({ action: "post", channel: "<the channel id from list_channels>" }));
if (check.outcome !== "preview") return { channels, check };
return JSON.parse(await tools.profession_reminder({ action: "post", channel: "<the channel id from list_channels>", confirm: true }));
```

## When not
- The profession totals, coverage and missing plans: `guild_professions` (skill `guild-professions`, open to any current guild member in a DM or guild channel).
- A member's own plan: `update_my_professions` (skill `profession-plans`).
- A member who is not an officer: these tools are not offered. Say it is an officer step.
