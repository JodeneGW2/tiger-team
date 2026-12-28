---
name: discord-channel-access
description: Officer: who can see or use a channel; allow, hide, blacklist, whitelist, "Member or higher", see, fully interact, exact permissions for roles or members
tools: channel_access, channel_permissions_set
uses: list_channels, list_roles, channel_permissions
---

# Channel access (officers and the GM)

## When to use
Real requests:
- "Allow roles with rank “Officer” to view channel <#...>"
- "In discord, create a rank called Friends and Family, give that rank permission to see channels <#...> <#...> ..." (one request, many channels)
- "Create a raid-guides and craft-requests channel under the Community section of this discord. Allow anyone with rank of Member or higher to be able to see and fully interact with the channel please."
- "make a role called Friends and Family with a light blue color, and let it see #general and #barrens"

## How
Order: (1) read, (2) change, (3) verify.
1. Read with `list_channels` and `list_roles` (skill `discord-read`) to get channel IDs and role IDs. For "X or higher", call `list_roles({ rank: "X" })` and use `atOrAbove[]` (id, name, position). If it names no such rank, ask which rank is meant.
2. Words to levels: "see", "view", "read" mean `see`. "use like a normal member", "talk in", "post in", "fully interact" mean `interact`. "hide", "blacklist from" mean `hide`. When the officer asks to give a role access, make the change. Do not skip it because the role looks similar to another role.
3. `channel_access({ channelIds, roleIds, level })`: level is `see` (view and read history), `interact` (see, send, react, attach, and join and speak in voice), `hide`, or `reset` (remove the role's overwrite). Other overwrites stay. Set the level explicitly even when the role seems to have the access already through @everyone or the category, and say that the explicit setting keeps the access if the defaults change.
4. `channel_permissions_set({ channelIds, targets, allow, deny, reset })`: only when the officer asks for exact permissions. `targets` is a list of `{ type: "role" | "member", id }`. Permission names are lower case (for example `view_channel`, `send_messages`). Administrator is refused.
5. Check with `channel_permissions({ channelId, roleIds })` and report what changed in plain words.

```js
const policy = JSON.parse(await tools.list_roles({ rank: "Member" }));
const roleIds = policy.atOrAbove.map(r => r.id);
const channels = JSON.parse(await tools.list_channels({})).channels;
const target = channels.find(c => c.name === "craft-requests");
const change = JSON.parse(await tools.channel_access({ channelIds: [target.id], roleIds, level: "interact" }));
const check = JSON.parse(await tools.channel_permissions({ channelId: target.id, roleIds }));
return { change, check };
```

Exact permissions, only when the officer asks for them:

```js
const exact = await tools.channel_permissions_set({
  channelIds: ["<channel id>"],
  targets: [{ type: "role", id: "<role id>" }],
  allow: ["view_channel", "send_messages"],
  deny: ["mention_everyone"],
  reset: [],
});
return JSON.parse(exact);
```

A "rank" that an officer asks to create is a Discord role: say that in a few words.

{{evidence: discord-change}}

## When not
- Do not invent a private-channel rule. If the officer did not ask for a private or hidden channel, add only the access they asked for.
- Two things in one phrase ("a blacklist and whitelist channel") are two channels, unless the officer says one shared channel.
- Never grant Administrator, directly or through a role. The tools refuse; say so.
- To create the channel first, use `discord-channels`. To make a new role, use `discord-roles-members`.
