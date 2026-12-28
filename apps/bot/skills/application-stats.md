---
name: application-stats
description: Officers only: counts about the guild applications, how applicants found us (question 18), counts by status, and the apply funnel (opened the form versus submitted)
tools: application_stats
---

# Application statistics

## When to use
Real requests:
- "Of all eligible applications in <#7020000000000000016> and <#7020000000000000014>, list by rank and number how people have found our guild, via Question #17"
- "can you list how applicants found our guild according to the last question on the application. List by rank and number and deidentify the compilation so the applicant remains private."

Other likely phrasings: "how many people applied this month?", "how many applications are still open?", "how many did we accept?", "why does the funnel say 313 started?", "what class do most applicants play?".

Only officers and the GM can read these counts. They are numbers only: no name, no Discord id, no character name, no answer text. The tool already de-identifies the result, so the privacy ask in the second request needs no extra work.

## How
Call `application_stats({ question?, since?, status? })`.
- `question`: a key (`source`, `position`, `schedule`, `teams`, `class`, `role`) or a number. Leave it out for question 18, "how did you find us". "The last question" is question 18. Only choice questions and question 18 are counted. `teams` counts who is okay with raiding with the other crew some weeks. Applications sent before that question have no `teams` answer. Before 2026-12-05 the source question was question 17, so an officer who says "question 17" about how people found us means `source`. An open answer such as the raid history is refused, because a count of it could point at a person.
- `since`: only applications sent on or after this day, `YYYY-MM-DD`.
- `status`: `submitted` (all), `open`, `awaiting_join`, `accepted`, `declined`, `archived` or `unclaimed`.

```js
return JSON.parse(await tools.application_stats({ question: "source" }));
```

## Results
- `answers` is the ranked list: `rank`, `label`, `count`. Answers typed by hand for question 18 are sorted into Discord, Reddit, a friend or guild member, Wowhead or Icy Veins, YouTube or Twitch, or Other. Give the list by rank and number, as asked.
- A bucket of fewer than 3 people is merged into Other, and Other shows as "fewer than 3" when it is still small. Say that small groups are hidden so nobody can be picked out. When `answers` is empty, say there are too few applications for a breakdown.
- `statuses` has `submitted`, `open`, `awaiting_join`, `accepted`, `declined`, `unclaimed` and `archived`. Every count of 1 or 2 shows as "fewer than 3", also `submitted` and the funnel numbers. When any group is hidden, a total next to it (`submitted`, `applications_counted`, `opened_form`) reads "not shown while a small group is hidden", because the total would give the hidden group by subtraction. Say that; never work out a hidden number.
- `funnel.numbers` keeps two numbers apart. `opened_form` is every time someone opened the apply form and made a draft, plus every submitted application; one person can count twice. `submitted` is the applications that were sent. Never call `opened_form` the number of applicants. When an officer asks why "313 people started", explain that this counts opens of the form, and that `submitted` is the real count of applications. Use the labels in `funnel.labels`.
- `basis` says what is counted: only stored applications. Decided applications are removed 90 days after the decision. Say so when the answer is about a long time.
- The result is private guild data. Never put it in a web search, and never guess who gave an answer.

## When not
- The funnel report that posts in #bot-log: the officer uses `/officer members funnel`.
- One applicant's answers, scores or follow-ups: not available in chat. The review thread of that applicant holds them.
- Who is signed up for a raid or away: `raid_roster` and `guild_time_off`.
