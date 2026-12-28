---
name: guild-time-off
description: Officers only: the vacation and time-off list, who filed /away, who is away this week or on a raid date
tools: guild_time_off
---

# Time-off list

## When to use
Real requests:
- "Show me the list for people who have submitted vacation or time off please"

Other likely phrasings: "who is away this week?", "who said they'll miss Sunday's raid?", "any vacations coming up?".

These are the notices that members file with `/away`. Only officers and the GM can read the list.

## How
Call `guild_time_off({})` for every current and upcoming notice. For one day or week, pass `from` and `to` as `YYYY-MM-DD`, for example the raid date from `raid_schedule`.

```js
return JSON.parse(await tools.guild_time_off({}));
```

The result has `today`, `range`, `count`, `truncated` and `notices`. Each notice has `member`, `mention`, `from`, `to` (both days included) and `reason` (work, family, travel or other). List each one as name, dates and reason, sorted by start date. Write dates with the weekday, such as "Sat Nov 14 to Mon Nov 16".

If `count` is 0, say that nobody has a current or upcoming notice for that range. Say once that the list holds only filed `/away` notices: a member who did not file one is not on it. If `truncated` is true, say that the list shows the first 100.

If access is refused, say in one line that only officers and the GM can read the list. These notices are private guild data: never put them in a web search, and do not post them outside the officer's request.

## When not
- A member's own notice, or filing or removing one: `my_time_off`, `file_my_time_off` and `remove_my_time_off` (skill `member-time-off`).
- Who is signed up for one raid: `raid_roster` (skill `raid-and-roster`).
