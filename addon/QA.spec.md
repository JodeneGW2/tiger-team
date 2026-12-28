# QA

Collect counters for one shared run.

## invariants
- Freshness: A second shared run replaces the first sample on the first repeat.
  over: repeated simulated errors
  via: qa-live
  because: The saved counters must describe the active run.
  kinds: none
- Demo history: The demo history follows the loot rule.
  over: the winner, group size and charge of each demo award
  via: the demo history follows the rule: winner, group size and charge of each award
  because: A demo must show members the same rule as a real raid.
  kinds: none
- Demo strategies: Demo strategies cover both nights and leave saved data alone.
  over: demo strategy rows
  via: demo strategies contain both nights and do not touch saved data
  because: A demo must not change what a raid lead saved.
  kinds: none
- Combat refresh: A changed debuff reaches the live raid view inside the performance budget.
  over: 40-player boss combat with raid aura events
  via: raid40_boss_combat
  because: Combat must see a new debuff without a cost that slows the game.
  kinds: none
- Groups refresh: A changed buff reaches the open Groups panel inside the performance budget.
  over: 40-player raid with Groups open and raid aura events
  via: raid40_groups_open
  because: The panel must stay correct and cheap while auras change.
  kinds: none
- Crafts search: A broad Crafts search stays inside the memory budget.
  over: a search of 60 crafters
  via: ui_crafts_broad_search
  because: A common search must not stall the game or keep memory.
  kinds: none
- Pull timer: Show the selected countdown immediately and discard the demo choice on exit.
  over: live and demo pull timers
  via: pull bar: a pull and a length choice redraw the bar at once, and the demo length ends with the demo
  because: The raid must see the duration that the lead selected.
  kinds: none
- Ready answers: Ignore missing, hidden and unknown game answers.
  over: ready check confirmations
  via: ready check: an answer that is missing, unknown or hidden changes no row
  because: Only an explicit decline means that the player is not ready.
  kinds: none
- Ready status: Read game answers each second and once more at the end.
  over: ready checks with missing events
  via: ready check: the addon reads the game status once a second and at the end, and keeps the answers it knows
  because: A missed event must not hide an answer.
  kinds: none
- Ready roster: Skip offline players and names outside the ready check.
  over: roster changes during a ready check
  via: ready check: the status read skips a player who is offline and a name that is not a row
  because: An unrelated player must not change the result.
  kinds: none
- Ready fallback: Keep game answers when the addon cannot send the pull query.
  over: failed addon messages
  via: ready check: the game ready check stays when the addon message fails, and a manual pull check still stops
  because: A failed addon message must not cancel a game check.
  kinds: none
- Ready display: Show a decline before a gear warning.
  over: players with gear problems
  via: ready check: a decline shows before gear problems, and a clicked ready with gear problems says so
  because: The lead must know who declined.
  kinds: none
- Boss target: Keep player surnames and leave NPC names unchanged.
  over: boss targets
  via: boss target: a two-word player name is the roster name, and an NPC name stays raw
  because: The recap must match the target to the roster.
  kinds: none
- Trade replay: Match the item, member and slot to the saved award.
  over: replayed trade notes
  via: a replayed trade note needs its award first and the same item, a known member and an exact slot
  because: A raid can have two copies of the same item.
  kinds: none
- Replaced note: Clear the old trade note when a claimed award replaces an unclaimed copy.
  over: replacement awards
  via: a claimed award that replaces an unclaimed copy in replay drops the stale reported_to
  because: The old recipient does not apply to the new award.
  kinds: none
- Replay cutoff: Ignore owner events that the download already covers.
  over: rank and ledger downloads
  via: downloaded rank and book cutoffs suppress stale owner events
  because: Replay must preserve newer records.
  kinds: none
- Reconnect: Clear the previous answer when a player disconnects.
  over: pull checks
  via: a disconnect clears the old answer, and a reconnect does not bring the pass back
  because: The lead needs a fresh answer after a reconnect.
  kinds: none
- Layout stop: Stop moving players when combat starts or the lead changes.
  over: group changes
  via: apply layout: combat or a lost lead stops the steps that are left
  because: Permission can change between moves.
  kinds: none
- Unclaimed handoff: Keep the first observation without a conflict when an unclaimed item moves again.
  over: writer, follower and replay
  via: two recipients of an unclaimed item cause no delivery conflict on the writer, follower or replay
  because: An unclaimed item has no winner.
  kinds: none
- Assignment reload: Keep a pending assignment when the character is unknown.
  over: downloaded assignments
  via: a pending assignment without a character stays assigned on reload
  because: An assigned item must stay out of unclaimed loot.
  kinds: none
- Boss drops: Show the result for each item and accept claims only on usable items.
  over: raider loot windows
  via: the current boss list shows winners to all raiders and accepts choices only for usable items
  because: Every raider needs the results even when they cannot roll.
  kinds: none
- Boss window: Show the winner in their class color when known. Update the name and color after reassignment. Replace the list at the next boss.
  over: raiders who can roll and spectators
  via: one boss window shows every drop and winner with buttons only on usable items
  because: A spectator needs the same results as a player who can roll.
  kinds: none
- Loot handoff: Accept the next boss from a new loot master with a slower clock.
  over: a change of loot master
  via: claim privacy: the claim target is the authorized writer, never this client, and the open choices go to a writer that has not got them
  because: Two computers can have different clock settings.
  kinds: none
- Demo results: Show simulated winners in their class colors for every drop when demo rolls close.
  over: local demo rolls
  via: demo mode (/qm demo and /qm demo raider) run full flows without altering real SavedVariables outbox
  because: Raiders must be able to check the results without sending loot messages or saving awards.
  kinds: none
- Dry run: End a dry run without waiting for awards.
  over: sample loot in a raid
  via: unsynced raid leader collects real dry-run claims and gives sample loot in memory
  because: The loot master keeps the results in memory.
  kinds: none
- Practice results: End practice without waiting for awards.
  over: real loot in a practice run
  via: practice loot uses green drops and real delivery for this login only
  because: Practice sends no award messages.
  kinds: none
- Practice messages: Preserve the practice flag when an open message has several parts.
  over: large loot messages
  via: open tag O round-trips multi-item batch with chunking and escaping
  because: Raiders need to know when to expect results.
  kinds: none
- Spectator sync: Keep work orders active during retries of an automatic Pass.
  over: a spectator with no usable drops
  via: an automatic Pass that fails for another reason than a throttle does not stop Orders gossip
  because: The spectator has no manual choice to send.
  kinds: none
- Credit alignment: Show the place and credit for the selected list in the choice tooltip.
  over: the personal credit line in the loot window
  via: claim window A: the choice tooltip gives the place and credit for the selected list
  because: Players can compare their balances when the Prized label stays above the credit line.
  kinds: none
- Release notes: Show unread changes once and return to the current release after dismissal.
  over: the in-game news popup
  via: news shows each unread release once, newest first, and a shared line only once
  because: A player who skips an update needs to see the changes in order.
  kinds: none
