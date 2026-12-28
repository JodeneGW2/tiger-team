---
name: channel-posts
description: Post in a guild channel for an officer: a call-out, an announcement, a gbank deposit request, or "post this in #professions". Also DM text to named members for an officer
tools: post_to_channel, send_dm_to_members
---

# Channel posts and DMs (officers, raid leads and the GM)

## When to use
Real requests:
- "can you post a call out in professions for this? just a summary of how many of which herbs and for what, and ask people to deposit in the gbank"

Other likely phrasings: "post this in #general", "announce in #raid that we start 15 minutes late", "put a note in #professions asking for flasks".

Only an officer (including raid leads and the GM) can ask the bot to post in a channel. Polls stay open to any member in skill `polls`. Never say that you can't post in a channel before you call the tool: the tool decides.

## How
- `post_to_channel({ channel, text, pingEveryone? })`: `channel` is the id from `<#id>` or the channel name. `text` is the whole message, up to 1,800 characters.
<!-- if-tool:recipe_materials -->- For material counts, call `recipe_materials` first and use its totals. Never guess a count or assume 1 of each.
<!-- /if-tool -->- Write the text from what the officer said in this chat and in the message they replied to. Keep it short and plain, like a guildmate wrote it: what is needed, how much, what for, and what to do. No forced jokes, no "Hey everyone!!!", no assistant phrasing, no sign-off.
- The officer sees the preview and decides what goes out, so draft what they ask for. Do not add private records that they did not ask for. When this chat read officer records, the preview works only in a DM or an officers channel.
- `pingEveryone: true` only when the officer asks for @everyone or @here in so many words. Otherwise the post pings nobody.
- The bot shows a preview here with Post, Edit and Discard buttons. Nothing is posted until an officer presses Post. Say that in one short line and do not paste the text again.

```js
return JSON.parse(await tools.post_to_channel({
  channel: "professions",
  text: "Herb call-out for raid consumables:\n- 40 Felweed (flasks)\n- 20 Dreaming Glory (healing pots)\n- 20 Terocone (flasks)\nIf you have any, please deposit them in the gbank. Thanks!",
}));
```

## DM named members
Real request: "send these Mac test steps to Rowan and Elm".

Only an officer (including raid leads and the GM) can ask the bot to DM members. Never say that you can't DM members before you call the tool: the tool decides.

- `send_dm_to_members({ members, messages })`: `members` are 1 to 10 people: a Discord mention or id, an exact Discord display name, an exact Discord username, or the exact name of the member's main character. Never guess a name from part of it, and never use an alt. A Discord username that many members start with is refused: ask for a mention. `messages` is the text, written from what the officer said: one entry up to 1,800 characters, or up to 3 entries for a longer text, each up to 1,800 characters, sent in order. Code blocks are fine.
- Send only what the officer wrote. Never add member records to the text.
- The bot shows a preview here with Post and Discard buttons. Nothing is sent until the officer who asked presses Post. Say that in one short line and do not paste the text again. The buttons then report each member: sent, failed with the reason (for example, their DMs are closed), not sure (the reply was lost, so it may have arrived) or not sent (the time ran out). Never send again to a member that is marked sent or not sure.
- A name that is not found, or that matches more than one member, is refused and named in the error. Nothing is drafted until every name is clear. Ask the officer for a mention or a full main character name.
- The preview shows the names and the text, so the bot drafts it only in the officer's own DM with the bot or in an officers channel. In any other chat you do not have the tool. Say: ask me in an officers channel or a DM. Only the officer who asked can press Post or Discard.
- `outcome: "sent"`, `"sending"` or `"discarded"` means the same draft was decided already. Say so and do not draft it again.

```js
return JSON.parse(await tools.send_dm_to_members({
  members: ["<@123456789012345678>", "Elm"],
  messages: ["Mac test steps:\n1. Quit WoW.\n2. Download the installer.\n3. Double-click it."],
}));
```

### Post results
- `outcome: "preview"`: the preview is up. Say so in one short line, for example "Preview's above. Hit Post when it looks right."
- An error means nothing was drafted. Say the reason in one plain line. Non-officers, non-text channels, channels where the caller cannot view and send messages, and a preview that this chat may not show are refused.
- `send_dm_to_members` gives the same `outcome: "preview"`. An error names each member that was not found or was unclear.

## When not
- A poll or quick vote in the current channel: use `create_poll` (skill `polls`, open to any member).
- A reminder that a time-off or raid change is needed: use `raid_schedule` or the run tools (skill `guild-runs`).
- A run or raid signup: `create_run` (skill `guild-runs`).
- A Discord channel topic change or pinned message: find the matching skill with `searchSkills`.
