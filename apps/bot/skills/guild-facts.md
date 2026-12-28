---
name: guild-facts
description: The guild's own records: active raid roster names and counts, which crew (Onyx or Amber) a member is in and how many are in each, raids held, bosses killed, joins, trials
tools: guild_facts
---

# Guild facts

## When to use
Any question or joke that states or asks something about the guild's own past or people. Do not guess these: read them. A question about which crew a member is in, or how many members a crew has, is also topic members. Real requests:
- "when did we last raid" (topic raids)
- "who joined the guild this week" (topic members)
- "when did we last raid and what did we kill" (topic raids, with the bosses)
- "vibe check for sure" (a joke about the guild: check what is true before you say it, for example whether the guild has raided yet)

## How
`guild_facts({ topic, query?, days?, limit?, offset? })`. One call for one topic. Run several topics together when the parts are independent.
- `raids`: `totals` (raids held, upcoming, cancelled, first and latest raid), the next raids, the past raids in the window (default 90 days) with signups and attendance, and the bosses with kills and pulls. `note` says "The guild has not held a raid yet" when none was held. Use `signed_in` for signups. If `attended` is null, say that no attendance record is available. Zero means the record shows no attendees. A substitute can make these counts differ. Never name who attended, or who has not been in a raid, from signups, join dates or these counts; follow `attendedNames` when it is there. Never say the guild "raided" or "wiped" unless this shows it.
- For a substitution by role, use the signups and absence flags from `raid_roster`. Do not query `members` for each candidate. Check a specific player only if a required detail is missing.
- `roster` lists the active raid roster by main character and role. Follow `nextOffset` with `offset` until null. Match a supplied list against `name` and any `discord` alias. Count each `mention` once. Flag ambiguous matches and missing mains.
- `members`: the roster summary, rank counts, who joined in the window (default 30 days), trials and how many left. Omit `query` for this summary. Supply a name or character in `query` to get only `matches`. `activeRaidRosterCount` counts each active Raider, officer and GM once, even with no main or spec; alts do not add to it. This is the raid roster, not all Discord server members. `rankCounts` keeps every rank separate. Rank `member` is a non-raiding social rank (`raiding: false` on rows in `matches` and `joinedInWindow`): never count or suggest `member`-rank players for raid roles, backups or raid compositions unless they are explicitly signed up or specifically asked about. `activeRaidRosterRoleCounts.unrecorded` means no recorded main role. Never replace this count with seat targets, open raid seats, reserve openings or a 20-seat board. Do not claim fixed reserve openings or infer a bench without a record. Every person has a `mention` to write in your reply. `crewCounts` is the number of active members in each crew (`onyx`, `amber`); a member with no crew is not counted. Each person in `matches` and `joinedInWindow` has a `crew` (`onyx`, `amber` or null for none yet). Say Onyx or Amber, and say "no crew yet" for null. A person in `matches` can have `addonSpecs`: for each character that the addon read, the specs (active first, as "Holy 31/0/20 (active) · Retribution 0/11/40"), the spec that the member set with `/me` (`meSpec`), and `differsFromMe` when the active spec is another one. Say plainly when they differ, and say that loot always uses the `/me` spec. Never say the addon changed a spec. The summary also gives officers counts of applications and open trial reviews. Never ask for application text or review scores: they are not available.
- An empty result is a fact. Say that nothing was recorded; do not fill the gap with a made-up story. A joke may use only what the records show, or clearly invented comedy that nobody could take for a guild fact.

```js
const [raids, joined] = await Promise.all([
  tools.guild_facts({ topic: "raids", days: 60 }),
  tools.guild_facts({ topic: "members", days: 7 }),
]);
return { raids: JSON.parse(raids), joined: JSON.parse(joined) };
```

## When not
- <!-- if-skill:member-loot-gear -->For awards, drops and claims, use the `member-loot-gear` skill. <!-- /if-skill -->For earlier messages to the bot, use `chat-history`.
- The next raid date or who is signed up: `raid_schedule` and `raid_roster` (skill `raid-and-roster`).
- Standing rules (loot rules, how to apply): `search_knowledge` (skill `guild-info`).
- Game facts: skill `wow-game-facts`.
- A private fact about a member (their application or scores): not available, and you do not say it exists.
