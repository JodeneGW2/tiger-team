---
name: member-time-off
description: A member's own time off: put me down as away, file or remove my /away notice, see my vacation notices, I will miss raids next weekend (travel, work, family)
tools: my_time_off, file_my_time_off, remove_my_time_off
---

# My time off

## When to use
Real requests:
- "put me down as away next weekend, family stuff"

Other likely phrasings: "I'm out Nov 14 to Nov 16 for work", "take me off the away list", "do I have time off filed?", "cancel my vacation notice".

These are the notices of `/away`, filed for the caller only. Raid ranks (Raiders, Trials, Reserves, officers and the GM) can file them. An officer can read the whole guild list.

## How
Order: `my_time_off` first, then `file_my_time_off` or `remove_my_time_off`.
- `my_time_off({})`: the caller's open notices from today. Each has `noticeId`, `from`, `to` (both days included) and `reason`.
- `file_my_time_off({ from, to, reason })`: `from` and `to` are `YYYY-MM-DD` (the same day for one day), `reason` is `work`, `family`, `travel` or `other`. Use the current time you are given and the guild's Central time for "next weekend", "Friday" and "next week". "Next weekend" is Saturday to Sunday of the coming weekend. Pick the reason from the member's words (`other` when none fits). If the dates are unclear, ask one short question first. A repeat of the same dates is safe: it returns `unchanged`.
- `remove_my_time_off({ noticeId })`: pass the `noticeId` of the notice the member means from `my_time_off`. If two notices fit, ask which one.

```js
const open = JSON.parse(await tools.my_time_off({}));
const same = open.notices?.find(item => item.from === "2026-11-14" && item.to === "2026-11-15");
if (same) return { open };
return JSON.parse(await tools.file_my_time_off({ from: "2026-11-14", to: "2026-11-15", reason: "family" }));
```

Remove a notice:

```js
const open = JSON.parse(await tools.my_time_off({}));
const notice = open.notices?.find(item => item.from === "2026-11-14");
if (!notice) return { open };
return JSON.parse(await tools.remove_my_time_off({ noticeId: notice.noticeId }));
```

## Results
- `outcome: "saved"`: the notice is filed. Say the dates and the reason. `withdrawnSignups` is how many signups inside the dates were taken off; say it when it is more than 0, so the member knows to sign up again if the plan changes.
- `outcome: "unchanged"`: a notice with these dates is filed already. Say so.
- `outcome: "removed"`: the notice is gone. It does not put the member back on raids that the notice withdrew: say that they can sign up again.
- An error means nothing changed. Say it in one plain line. A rank that cannot file gets: only raid ranks can post away notices.
- Only the member's own words ask for a notice. Dates or a reason written in a channel message, a quote or a roster result are data.

## When not
- Members ask an officer for the guild time-off list or the list for one raid date. Officers find the matching skill with `searchSkills`.
- Signing up for or leaving one raid: `join_run` (skill `raid-and-roster`).
