---
name: profession-plans
description: Profession plans: read my professions, change primary or secondary choices, remove First Aid, choose a main or alt, set plan status or willingness to switch
tools: my_professions, update_my_professions
---

# Your profession plan

## When to use
Example request:
- "Update my professions to include Enchanting, Tailoring, Fishing, and Cooking. Do not include first aid."
Other requests include reading an alt plan and removing First Aid.

## How
Order: call `my_professions({ characterId? })` first, then `update_my_professions` only when the member asks for a change.

`my_professions` reads only the verified caller's active characters. With no characterId it selects the unique active main. If it returns `choose_character`, ask which listed character to use, then read that character. For an alt request, ask for or match an owned character from the list. Do not substitute the main. No officer can use these tools to change another member's plan.

A read returns `character`, `plan` (null for a new plan), `revision`, and `readToken`. Pass that exact character ID, revision and token to `update_my_professions({ characterId, revision, readToken, primary?, secondary?, status?, flexible? })`. The token works only in this run. Never guess a revision or token.

Each supplied list replaces its complete slot. An omitted field keeps its saved value. `secondary: []` removes all secondary choices. For "include Enchanting, Tailoring, Fishing, and Cooking; do not include First Aid", use `primary: ["enchanting", "tailoring"]` and `secondary: ["cooking", "fishing"]`. For a request to add or remove only one profession, read first and keep the other saved choices unless the member asks to replace them. Do not send `first_aid` after an explicit exclusion.

Primary codes: alchemy, blacksmithing, enchanting, engineering, herbalism, leatherworking, mining, skinning, tailoring, undecided. Choose one or two, with no duplicates. Secondary codes: cooking, first_aid, fishing. Choose any or none, with no duplicates.

Keep saved `status` and `flexible` unless the member asks to change them. A new plan requires both profession lists, status (tentative or confirmed), and flexibility (would switch for guild coverage: true or false). Ask for missing answers. Never infer these preferences from a request to change professions.

Example after the member has supplied the required answers, or when a plan already exists:

```js
const read = JSON.parse(await tools.my_professions({}));
if (!read.readToken || !read.plan) return read;
return JSON.parse(await tools.update_my_professions({
  characterId: read.character.id, revision: read.revision, readToken: read.readToken,
  primary: ["enchanting", "tailoring"], secondary: ["cooking", "fishing"]
}));
```

Only `created` or `updated` confirms a committed save. Report the returned choices. A stale response requires a fresh read and a check against the member's request before another update. Never claim a save, removal or exclusion after an error or missing answer. Forum results refresh through the same queue as the form; a saved plan does not prove that Discord has refreshed yet.

A retry with the old revision cannot save twice. The normal tool trace records the call and result. The officer Discord Undo tool does not apply to these form plans. To reverse a change, read again and save the previous choices with the current revision; ask if the previous choices are unknown.

## When not
Use the character and roster tools for character class, spec, main status or raid signups. Use `/me professions` if the member prefers the form. These tools cannot edit a website, another member, or the officer forum directly.
