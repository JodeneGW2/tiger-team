---
name: officer-surveys
description: Guild Master surveys in a DM: see or change the monthly survey draft, start a quick survey, set its title, who gets it and its questions, skip or restore it, show the recipient preview
tools: manage_surveys
---

# Member surveys (the Guild Master, in a private DM)

## When to use
Requests:
- "what's in this month's survey draft"

Other likely phrasings: "start a quick survey about raid times", "make that Amber only", "change the title to Raid night check-in", "add a choice question for the best night, Tue, Wed or Thu", "skip the survey this month", "bring the survey back", "show me who would get it".

These do what the `/officer members survey` buttons do: edit a draft, skip or bring it back, and preview the recipients. They work only in a private DM with the bot, and only for the current active Guild Master. In a server channel, say: ask me in a DM. For an officer who is not the GM, say that only the GM can do this.

## How
Order: `manage_surveys` with action view first in every turn, then the change, then preview when the GM wants to check who gets it.
- `manage_surveys({ action: "view", campaign?, page? })`: with no `campaign`, the monthly draft of this month and the first page of drafts, open surveys and skipped surveys. For a request by title, follow `nextPage` until it is null, even after a match. If `duplicateTitle` is true or several titles match, ask which survey the GM means before any change. Give the state and audience of each match. If you cannot check every page, ask for the survey ID. Each has `id`, `title`, `state`, `version`, `audience` and `audienceLabel`, `questions`, and counts (`eligibleMembers` for a draft, `invited` and `answered` for a sent survey). It never shows an answer or a name. Read it again in each new turn: the version is how the bot knows that the GM saw the latest draft.
- `manage_surveys({ action: "start" })`: a new quick survey draft with the questions of the monthly survey. Five drafts is the most.
- `manage_surveys({ action: "edit", campaign, version, title?, audience?, questions? })`: `campaign` is `monthly` or an `id`. `version` is the one from the last view. Give only what changes: a field left out keeps its saved value. So "make that Amber only" is `audience: "amber"` and nothing else. `audience` is `all`, a rank (`gm`, `officer`, `raider`, `founding`, `trial`, `reserve`, `member`) or a crew (`onyx`, `amber`). `questions` is the whole list, 1 to 5: `{ kind: "rating", text }` (1 to 5), `{ kind: "choice", text, options }` (2 to 5 options) or `{ kind: "written", text }`. To add or change one question, copy the others from view and send the full list. A refusal lists every problem, and nothing was saved.
- `manage_surveys({ action: "skip", campaign, version })` and `manage_surveys({ action: "restore", campaign, version })`: put a draft aside, or bring a skipped one back. A monthly survey of a past month stays skipped.
- `manage_surveys({ action: "preview", campaign, version })`: the bot posts the signed recipient preview in this DM. It has every name, page by page, and the Send button on the last page. Tell the GM to reply directly to the preview with “next page” if needed, then “send it” on the final page. The buttons also work. If nobody qualifies, explain that there is nobody to invite.
- A result with `survey` and an error means the survey changed since the last view. Read the survey in the result, tell the GM what it is now, and make the change again with the new version only if the GM still wants it.
- You cannot send a survey. Only the GM can approve the final preview by direct reply or button. A general yes does not approve it. Never say that a survey was sent, scheduled or approved. After each change, say what changed in one plain line.
- Write the survey words in the guild voice: short, plain, no forced jokes. Do not put member names in a title or a question.

```js
return JSON.parse(await tools.manage_surveys({ action: "view", campaign: "monthly" }));
```

```js
// "make that Amber only": read the version first, change the audience only, then show the preview.
const { survey } = JSON.parse(await tools.manage_surveys({ action: "view", campaign: "monthly" }));
const saved = JSON.parse(await tools.manage_surveys({ action: "edit", campaign: survey.id, version: survey.version, audience: "amber" }));
if (saved.outcome !== "saved") return saved;
return JSON.parse(await tools.manage_surveys({ action: "preview", campaign: saved.survey.id, version: saved.survey.version }));
```

## When not
- Members answer in the invitation DM. To turn surveys off, use `set_my_settings` (skill `member-characters`).
- The results of a closed survey: they post to the survey results forum by themselves. Do not read or guess answers.
- A post in a channel: `post_to_channel` (skill `channel-posts`).
