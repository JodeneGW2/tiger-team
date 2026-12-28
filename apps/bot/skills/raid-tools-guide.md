---
name: raid-tools-guide
description: How to get the in-game addon to show boss plans from Discord, sync strategies, Send to the raid, pull and gear checks, raid groups, invites, fight recap, settings, /qm demo, cooldown bars in Quartermaster, version
tools:
uses: loot_guide
---

# Raid Tools in the addon

## When to use
Real requests:
- "how do i sync the ingame app with strategies posted in discord"

Other likely phrasings: "how do boss plans get into the addon?", "where do I see the strategy in game?", "what does Send to the raid do?", "how does the pull check work?", "how do I move players between raid groups?", "what is Invite all sign-ups?", "who can see the Groups page?", "how do I turn off a Raid Tools part?", "what is /qm demo?", "which addon version do I need for raid?", "why is my strategy old or missing in the addon?".

This is the one home of the Raid Tools facts of the addon: other skills point here and do not repeat them. It is the guide for anything about Raid Tools in the addon. The facts below are checked against the addon code. Answer from them, in your own words. Do not say "it is not in the guide" for a question about Raid Tools. If a detail is not here, say you are not sure and send the member to the pinned guide in #raid or https://tigerteam.gg/addon. Never invent a button or a feature.

## How
There are no tools to call for the facts. Read them here.<!-- if-skill:loot-guide --> For install, update, privacy and loot questions, read the loot guide: `loot_guide({ query })` (skill `loot-guide`).<!-- /if-skill -->

### How a boss plan gets from Discord to the game
1. The raid leads talk about a boss in a post of the #raid-strategies forum.
2. An officer or raid lead mentions the bot in that post. For a new plan, the bot reads the post, checks guides and raid logs, and uses the confirmed roster for assignments. Without a roster it drafts by role. The draft has **Confirm**, **Edit** and **Discard** buttons.
3. A raid lead presses **Confirm**. Only then is the plan live. A draft is never live by itself.
4. The raider installer (the small background app from https://tigerteam.gg/addon) fetches the confirmed plans about every 15 minutes and writes them into the addon folder.
5. The game reads that file at login or at `/reload`. A new plan does not show until then. After the installer has run, type `/reload` or log in again.
6. In the raid, the raid lead (or an assistant) opens **Strategy**, picks the boss and presses **Send to the raid**. The plan opens on every raider's screen, and the addon marks the raider's own lines. The button then reads **Send again**. A raider who does not have the plan yet gets it after the next reload.

So members never copy a plan into the addon by hand. The plan comes from Discord through the installer. The addon needs the installer running to get new plans.

Edit in game: a raid lead or assistant presses **Edit** in the Strategy page. The change shows on everyone's screen at once, marked as not confirmed. A change from a raid lead also goes to #raid-strategies as a new draft. A raid lead presses Confirm there to make it the real plan. Each boss has one plan for every raid. The Strategy page has one tab, "All raids", that lists every boss.

### Where Raid Tools is
Type `/qm` to open the hub. The RAID part of the sidebar has **Overview**, **Strategy**, **Checks**, **Groups** and **Recap**. `/tt` and `/tigerteam` work like `/qm`.

- **Overview** shows raid readiness. A raid lead sees the boss that is shown (with **Send to the raid**, **Change boss** or **Choose a boss**), raid readiness with **Run pull check**, and the last pull. A tank sees tank lines and cooldowns. A healer sees healer mana and cooldowns. A raider sees own readiness and own lines.
- **Strategy** is the plan: phases, lines, cooldowns and the pull check list for the boss. Buttons: **Open on my screen** (everyone), **Send to the raid** and **Edit** (raid leads and assistants).
- For a boss pull check, use **Choose a boss** or **Change boss**, or use **Send to the raid** on the strategy. Manual checks and checks started with a ready check use that shared boss. **Open on my screen** only opens a local view. With no boss selected, the check covers durability only. Run a new check after changing bosses.
- **Checks** has these tabs. **Pull check** shows one column per buff and consumable of the boss. A raider who has it shows the icon, and one who lacks it shows a red slot. Raid leads and assistants start it and see the full table. A raider sees only own result (the tab is called **My readiness**). **Gear check** shows missing enchants and items to repair for each raider (leads). **My gear** shows your own gear (everyone). **Addons** shows who has an old addon, an old plan, or a part turned off (leads).
- **Groups** (raid leads and assistants only, hidden for raiders). See below.
- **Recap** is the fight recap: each pull, kill and wipe of the night, with a verdict, role icons, deaths and the boss health at the wipe. It has **Pulls** and **Bosses** tabs. Everyone sees it. If the combat log was on, select **Reload for full log** to see damage, healing, interrupts and dispels.

### Raid groups
- The **Now** tab shows the real raid groups. The **Planned** tab shows the layout from the confirmed sign-ups of the next raid.
- **Planned** fills open places in this order. Tanks go first, then healers, melee and ranged players. Automatic placement keeps melee and ranged players in separate groups. Party buff icons preview the planned groups. Raid buff icons show current effects.
- Move a player: drag a player onto another player to swap them, or onto an empty row to move the player. Click a player, then click the target, also works. Not in combat.
- Moves in **Now** happen in the game at once. A move in **Planned** changes only the plan on your PC. It moves nobody, and **Reset plan** undoes it.
- **Apply layout** moves each player to the planned group.
- Only the raid lead or an assistant can move players. A group holds 5 players.
- Raid buff icons sit above the INVITES section. A missing buff is red. Hover an icon to see who has it and who in the raid can give it. Each group box also has small icons for the buffs of that group.
- The **INVITES** section:
  - **Invite all sign-ups** invites the confirmed sign-ups of the planned raid who are not in the group, and makes the group a raid when needed. It shows how many are still missing.
  - **Make a raid** shows when you are in a party. It turns the party into a raid.
  - The name box: type names with commas, then **Invite**, or **Give assist** (only the raid leader can give assist).
  - **Auto-invite on "inv"**: a guild member who whispers `inv` gets an invite.
  - Inviting needs raid lead or assist in a raid, or party leader in a party. It does not work in combat.

### Settings
The hub keeps the same size on every page. Use the minus and plus buttons in the header to change the window scale in 5% steps. Right-click the percentage to fit your screen. The hub remembers your choice after a reload. Floating raid windows keep their own size. Recap gives more room to the pull list, timeline and breakdown. Each floating raid window has a visible lock. Outside combat, click the lock, drag the window, then lock it again. On Raid cooldowns, the gear lets you choose spells. Unlock the window to show the grip in the lower right corner. Drag the grip to resize the window or right-click it to restore the default size.

Each Raid Tools part has its own switch in the hub Settings, in Raid Tools: Boss strategy, Lead bar, Raid timers, Pull check, Gear check and My gear, Cooldown bars, Reminders, Fight recap, and Raid groups, invites and totems. All parts are on until a member turns them off. A part that is off is hidden. Slash commands: `/qm modules` lists the parts, and `/qm modules strategy off` turns one off.

### Commands
- `/qm` opens the hub. `/qm settings` opens Settings. `/qm strategy` shows or hides the strategy window, and `/qm strategy <boss>` opens that boss.
- `/qm pull`, `/qm break`, `/qm timer` and `/qm stop` run raid timers (raid leads).
- `/qm demo` starts a demo with made-up data, so a member can look around Raid Tools without a raid. Use it again to leave. `/qm demo raider` shows the raider view.
- `/qm guide` opens the in-game guide.

### Who sees what
- Raid leads are officers. The raid lead tools (Send to the raid, Edit, Groups, invites, full pull check and gear check, Addons) are for the raid leader and assistants of the group. A raider never sees another raider's pass or fail.
- Raiders see the plan, own pull check result, My gear, timers, cooldown bars and the recap.
- Discord keeps the plans and records. The addon runs everything live in the raid, loot included.

### Installer and version
- The raider installer updates the addon by itself. Get it at https://tigerteam.gg/addon (sign in with Discord on the site).
- After the installer updates Quartermaster, type `/reload` when it is safe. What's new opens after the update loads. Use `/qm news` or click the version at the bottom of the hub to read it again. If your version is old, let the installer update or run it again from the site.
<!-- if-skill:loot-guide -->- Questions about install steps, privacy or loot rules: use the loot guide (below).

```js
const updates = JSON.parse(await tools.loot_guide({ section: "updates" }));
const found = JSON.parse(await tools.loot_guide({ query: "installer" }));
return { updates, found };
```
<!-- /if-skill -->
## When not
- A raid lead can write a boss plan from a post or set up the strategy forum.
<!-- if-skill:loot-guide -->- Loot, claims, loot master, proxy claims, addon privacy and install steps: skill `loot-guide`.
<!-- /if-skill --><!-- if-skill:member-loot-gear -->- A member's own loot record or gear plan: skill `member-loot-gear`.
<!-- /if-skill -->- For raid times, sign-ups, and rosters, use `raid-and-roster`.
