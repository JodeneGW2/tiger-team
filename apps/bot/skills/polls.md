---
name: polls
description: Start a Discord poll in the current channel for any member: make a poll, quick vote in the channel, ask the group to choose
tools: create_poll
---

# Polls

## When to use
Real requests:
- "Hello tiger team, are you able to create a poll in discord?"

Other likely phrasings: "make a poll for raid night: Wednesday or Thursday", "poll the channel on which boss we try next", "can we vote on this?".

Any member can ask. The poll is a real Discord poll in the channel of the request, not a list of reactions.

## How
- `create_poll({ question, answers, durationHours?, multiselect? })`: post the poll at once. `question` is up to 300 characters. `answers` are 2 to 10 short texts, each up to 55 characters. `durationHours` is 1 to 768 and defaults to 24. Set `multiselect: true` when people may pick more than one answer.
- If the member gives no answers, ask for them in one line, or use the obvious ones (Yes and No for a yes or no question). Do not invent options for a real choice.
- Call it once for each poll. The poll shows in the channel when the call returns, so your text only needs a short line, such as "Poll's up!". Do not paste the question and answers again.
- A poll never mentions anyone. Do not write @everyone, @here or a role in the question.
- A poll posts at once, so outside a DM or an officers channel it may not name a person or copy text from officer records that you read in this chat. Member records and ordinary words are fine.

```js
return JSON.parse(await tools.create_poll({
  question: "Which night works best for the Karazhan run?",
  answers: ["Wednesday", "Thursday", "Saturday"],
  durationHours: 48,
  multiselect: true,
}));
```

### Poll results
- `outcome: "posted"`: the poll is up. Say so in one short line.
- An error means no poll was posted. Say the reason in one plain line. The caller may lack permission to send messages in this channel, or the bot may lack the Create Polls permission there.

## When not
- Asking the bot to post a message or announcement in a channel: only an officer can do that. Give a short refusal when a regular member asks.
- A run or raid signup: `create_run` (skill `guild-runs`).
