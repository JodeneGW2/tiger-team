# Legendary chains

Design rule from the owner: a guild of 40 to 50 people can accept that rare
failures need an officer. Failures must be visible, easy to understand, and
hard to exploit with ordinary officer actions. Do not add machinery to remove
a failure that is rare, detected and recoverable.

## 1. Goal

A Legendary precursor goes to a member by one published order, fixed for the
current loot season. No
officer can choose the recipient, change the order, add an eligibility
exception, or decide for a member. The award uses no credit and changes no
turn. Any member can see why they were selected or skipped.

First chain: Taldramir, the Whispering Wood.

| Item | ID | Notes |
|---|---|---|
| Twisted Bough of the World Tree (precursor) | 266151 | Epic (quality 4), BoP, not Unique, Priest/Shaman/Druid. Drops from Nythus the Dreambound, Hyjal Summit. |
| Undying Leaf (component) | 266436 | Tracked component. |
| Bough of the World Tree (stage 2) | 266152 | Stage 2 item; tracked for possession checks. |
| Taldramir (final) | 266153 | Legendary final reward; tracked for possession checks. |

Game facts the design uses. Each one is tested in game, with the live client,
and recorded before activation. Where a fact is not certain, the design does not depend on it
for a PREVENT guarantee.
- F1. A BoP item can be traded for a limited time after loot (about 2 hours;
  the timer may count only time played), only to players at the kill.
- F2. A character is in one raid group at a time.
- F3. A weekly lockout is per **character**, not per member.
- F4. The master-loot candidate list shows who can get the item. It can also
  leave out a player who is out of range, released, or offline, and it can be
  empty when the API is missing. It proves "can receive", never "absent".

## 2. Scope of version 1

In: one chain with versions, the precursor walk, the 60-second pass, fallback,
delivery and holders, the end-of-raid record, the stand-in import, positions,
the activation check, Discord commands with chat parity, the audit record,
the public policy text.

Out (later, each with its own review): component allocation (version 1 only
tracks components), `component_done`, `chain_done`, a public site view of
member records.

## 3. Owner decisions

1. Order = the current loot season's starting Prized Main Spec tiebreaker order
   (`qm_seasons.opening_order.prized`), then later enrollees in that season.
   Season 1 uses the original randomized draw. Subsequent seasons use the
   inherited order established from the previous season's closing Prized Main
   Spec standings. No new draw, and no reconstruction from past wins. Fixed
   throughout the season for all chains and shared across both crews. At the
   beginning of each new loot season, Legendary priority follows the new
   season's opening Prized Main Spec order while existing Legendary ownership
   and chain progress are preserved.
2. Qualified members first, then recruits, both in that order. No credit or
   turn change.
3. Opt-in is advance acceptance. The 60-second prompt only lets the member
   pass. No answer = keep.
4. A pass excludes the member from that copy in all later processing, also
   fallback. Only the member can pass.
5. Present = the member's main is in the raid group at loot open. A
   disconnected member who stays in the group keeps a pending award under the
   existing disconnect rules.
6. One guild-wide list for each chain.
7. Selection, acceptance and confirmed delivery are separate states.
8. Holder = actual possession, by any path. A wrong delivery is still an
   incident.
9. The GM or Loot & Gear Officer announces each publication, change or
   retirement. Only the first publication of Taldramir has no 72-hour wait.
10. Components: tracking only. No credit, no turn, no allocation.
11. Activation needs a holder check. No history is not proof of no holder.
12. Upload order never decides priority. No live rule 32 path. Records make
    roster effects visible.

Named decisions referenced below:

- **D1.** A missing report never holds a copy. The walk runs on the best
  facts, the addon and the permanent record name the missing report, the
  offer reminds the member to pass if they already have the item, and a
  later duplicate is an incident with no rewrite. The stand-in import is in
  scope. Reason: losing a Legendary is too high a price for a rare duplicate.
- **D2.** `PASS <code>`. A pass stays specific to the physical copy. The
  code is short, unique in the raid, and kept across reload and handoff.
  Addon users keep the Pass button. Reason: the loot policy does not change
  for an implementation detail.
- **D3.** An officer invite is pending only. The member's confirmation is
  the opt-in, subject to the freeze.
- **D4.** No officer reconfirm request. Members leave by themselves;
  eligibility checks remove the rest.

## 4. Guarantees

PREVENT = the system stops it. DETECT = the system finds it and shows it.
HUMAN = an officer resolves it from the records.

| # | Guarantee | Class | Mechanism | Residual case |
|---|---|---|---|---|
| G1 | One fixed position per member per loot season (across rejoin, role, character, crew, a prized win, or a Legendary win) | PREVENT | Checked `qm_seasons.opening_order.prized` for the season plus append-only per-season late-enrollment rows, never updated or deleted within a season (5.1, 5.2). A new season starts from its own `opening_order.prized` without changing earlier seasons or frozen snapshots. | Missing or invalid `opening_order.prized`: assignment stops, HUMAN |
| G2 | A raid's list is fixed at freeze | PREVENT | Saved snapshot with an id, read only from frozen tables (7.1) | none |
| G3 | Addon and bot select the same member | PREVENT | Bot replays the chain events against the snapshot and the bound roster | Conflict, nothing booked, HUMAN |
| G4 | No officer selects, skips or passes for a member | PREVENT for ordinary actions | No officer write changes interest; no proxy pass; one exclusion check (8.4) | An edited saved file: DETECT (member DM after upload), HUMAN |
| G5 | A pass binds to one offer and one copy | PREVENT | One open offer per raid; each offer has a code; a whisper must carry it (8.5) | none found |
| G6 | A member who passed never gets that copy from the system | PREVENT | Exclusion check in walk, fallback and Give | The winner trades it to them (F1): DETECT (possession without delivery), HUMAN |
| G7 | No second precursor in one raid | PREVENT | Exclusion check includes winners of this raid, delivered or not | none |
| G8 | No second precursor when the first delivery is stored before the next freeze | PREVENT | Holder in snapshot | none |
| G9 | No second precursor when the first report is missing | DETECT, then HUMAN | End-of-raid record (9.1), unreported notice in Discord and in the addon, offer text "Already have one? Pass", possession report, late-upload incident | A member with no addon who keeps a second copy: incident when the report arrives |
| G9a | A missing report never blocks an allocation | PREVENT | The walk never waits for a report (D1) | none |
| G9b | An old addon cannot be the loot writer for a raid with an active chain | PREVENT | Version gate on the package, on writer status and on handoff (7.2) | A loot master who uses the game's own loot menu: wrong delivery, DETECT |
| G10 | Holder status from facts, at once | PREVENT | Writer's final `given`, mapped to the member through any linked character | Wrong holder: HUMAN (`holder_void`) |
| G11 | Late facts never rewrite history | PREVENT | Append-only; a contradiction is a new record and an incident | HUMAN |
| G12 | Chain awards and tracking never change credit, turns, or priority for another Legendary | PREVENT | No ledger fields | Fallback uses normal prized rules, with their existing order effects (which affect the next season's opening prized order, not the current season's fixed Legendary order) |
| G13 | No live rule 32 path | PREVENT | Read-only table, version gate | none |

## 5. Positions

### 5.1 Seasonal order

Use the raid's loot season for a freeze. Use the open loot season for the
current list. A member's place in `qm_seasons.opening_order.prized` starts at
one. Season 1 uses the saved draw. Later seasons use the checked result from
section 6 of the loot policy. Never draw again or reconstruct turns from wins.

Onyx, Amber and all chains share that order. Offer the copy to qualified
members first, then to recruits. Use seasonal position within each tier.
Check eligibility separately. A change of main, role, interest or
qualification does not change position.

Append late enrollees in one order. Use the first applicable enrollment
time and break ties by member ID. A recruit without an account can precede
a later enrollee who has an account. Reserve the recruit's place even if
they leave before the first freeze. An absent member cannot receive an offer.

Section 6 applies before the list walk. Send a precursor mapped to a closed
season to officers. Skip offers, fallback and automatic awards. Keep any
confirmed physical receipt separate from award authority. Leave both
seasons' ledgers unchanged.

### 5.2 Storage and corrections

Use the saved opening order directly. Keep late enrollments by season and
member ID because `joined_at` can change when a member returns. The bot
must reject invalid opening data. Officers cannot choose an order.

A checked correction before the first award applies to later freezes.
Keep the original raid snapshot for earlier freezes. After an award, record
a cross-season incident under policy section 7. Never change a delivered
award or an earlier audit record to match the new order.

## 6. Chain records

### 6.1 Tables

The schema for `qm_chains`, `qm_chain_versions`, and `qm_chain_events` lives in
[161_legendary_chains.sql](../packages/core/migrations/161_legendary_chains.sql)
and [166_taldramir_immediate_first_publish.sql](../packages/core/migrations/166_taldramir_immediate_first_publish.sql).

- Status as of a time: `holder` if a `holder` row exists that no
  `holder_void` voids; else the latest of `opt_in` and `leave`.
- Only the member writes `opt_in` and `leave`. An officer can write
  `invite` (D3): it changes no status. The bot DMs the member a Confirm
  button; a tap writes the member's own `opt_in`. A confirmation counts for a
  raid only when it is recorded before that raid's freeze, like any opt-in.
  There is no officer reconfirm request (D4).
- `holder` sources: `delivery` (bot, from a writer's final `given`, 8.7);
  `check` (activation, from a stored `given` only); `member` (the member
  declares possession, `/me legendary`).
- `holder_void` needs both: the member confirms with a DM button, and the GM
  or Loot & Gear Officer records it with a reason. The bot announces it. The
  old row stays.
- More than one `holder` row for a member can exist (one per evidence). The
  bot flags a member with two distinct physical copies, whatever the arrival
  order (8.8).
- A version is never changed. The snapshot uses the newest version with
  `effective_at <= freeze`. The announcement lists members who lose or gain
  eligibility.
- No raid lock on chain writes: the snapshot is saved at freeze, so a later
  write cannot reach it.

### 6.2 Activation check

Before an officer activates the chain, all four checks must pass.

1. The bot has listed every stored `given` of items 266151, 266152 and 266153.
   It writes a `holder` (`check`) only for a `given` that passes the
   final-receipt rule of 8.6 (writer install, slot, item, recipient is the
   decided winner's character). Other `given` rows, `loot_seen` and incidents
   with no recipient are listed for officers and not made into holders; the
   member DM of item 2 covers them.
2. The bot has posted a notice and DMed every member who opted in: "If you
   have or had the Bough, tell me with /me legendary."
3. The game tests of F1 to F4 (section 1) are recorded.
4. The current open loot season has a non-NULL `qm_seasons.opening_order` that
   passes `parseOpeningPrized` (valid JSON with a `prized` array of non-empty,
   unique member IDs; the original draw in Season 1, or the inherited closing
   Prized Main Spec order in subsequent seasons). The bot checks saved positions
   against this order again at activation. A mismatch stops activation.

Activation does not check every officer's addon. The loot master and each
stand-in must load the current raid package with a supported addon before
they take over loot. The bot checks each writer at raid start and at each
handoff (7.2).

## 7. Snapshot and Data.lua

### 7.1 Snapshot

The bot saves precursor mappings with the raid snapshot. A later catalogue
change cannot revise a frozen list, a delivered copy or a fallback booking.
If the precursor had no mapping at freeze, a fallback award still waits for
an officer to map the item under rule 18. The addon receives
the existing `item_seasons` entries. The bot checks for a frozen active list
in the 30 minutes before a scheduled raid starts. If it finds one, rollover
waits so a new package cannot combine two seasons.

The first snapshot write checks the raid season and saved opening order
again in the same statement. If either changed, use the snapshot another
writer saved or retry with the new inputs. Stop after three attempts.

At freeze the bot assigns any missing positions for the raid's loot season
(from that season's checked `qm_seasons.opening_order.prized` plus late
enrollees, including recruits without accounts), then saves for each chain with
an active version: chain id, version, precursor id, classes, roles, and every
member with status `interested` or `holder`, raid rank, with seasonal position,
tier, frozen main, eligible with reason and the last role or main change (who,
when), `holder`, and `unresolved` (an undelivered chain award with no proven
failure, from any raid, derived from stored events; no timer).

The snapshot reads only frozen values and is immutable once written. Opening a
later loot season never rewrites an already frozen raid snapshot, its stored
positions, or its recorded decisions and corrections. The snapshot has an id
and a version.

### 7.2 Data.lua

- `Store.DATA_SCHEMA = 3`, `Store.DB_SCHEMA = 2` (defined in `Store.lua`).
- Old addons (G9b). Withholding chain data is not enough: an old addon with no
  data or a schema 3 `Data.lua` opens no claims but still writes `loot_seen`
  and `given`, and an old addon with a cached schema 2 package of the raid can
  open claims, write events, and take a handoff. Because the bot binds an
  unbound event to a raid by time and lets the first `loot_seen` set the writer
  (`addon-sync.ts`, `addon-events.ts`), a raid with an active chain enforces:
  - **Writer gate (bot).** An install can become the writer of the raid, at
    the start or at any handoff (including a game-driven loot master change),
    only when it has a stored binding to that raid's chain-capable package
    (`snapshot_id`, `DATA_SCHEMA = 3`, version at or above
    `min_writer_version`). Events from any other install are evidence only:
    they never set or change the writer and never decide a copy.
  - The bot sends the package of that raid only to an install at or above
    the minimum. A schema 2 package of a chain raid is never built, so an old
    install can have a cached one only from before the chain took effect;
    for the first Taldramir raid, officers must check that all writers
    have updated and loaded the current raid package before loot starts.
  - A current addon refuses to hand the writer role to, or take it from, an
    install whose presence `P` version is below the minimum.
  - **Physical limit (HUMAN).** The bot cannot stop an old client in the
    loot master seat from giving the Bough. If that happens, the `given` is
    evidence: the recipient becomes a holder by the wrong-receipt rule
    (8.6), an incident opens, and the copy's record says "given by an
    unsupported addon". Check the new loot master before giving them control.
- `snapshot = { id, version }`. The walk runs only from a frozen package.
- `assignments` is removed. New `chains` array of rows (never maps with
  number keys), with `precursor_id`, `possession_ids`, `candidates`. No wire
  change for seasonal priority: schema 3 keeps the same `position` and `tier`
  fields on each candidate row, populated from the raid's loot season.
- The uploader's `ledgerdata` reader learns the new fields and kind.

## 8. The walk

### 8.1 One copy at a time

Each raid has at most one open chain offer. Copies are processed in loot
order. A copy starts after the earlier copy has its award event. Chain copies
start after the batch claim window closes. Unrelated loot continues.

Copy identity. When no source GUID is known, `ClientAdapter.lua` keys a slot by
the loot-window opening, so a reopened corpse gets a new key and slot numbers
can change between openings.
A chain copy has a stable key `copy_key = raid_id:source_guid:item_id:n`.
`source_guid` comes from the game's loot source for the slot (never the
slot number); `n` numbers the undelivered copies of that item from that
source, from 1. Rules:
- A precursor seen in a loot window matches an undelivered chain copy with
  the same `source_guid` and item; only a precursor beyond that source's
  count starts a new copy. Copies from different sources are never matched
  to each other.
- Identical precursors on one source cannot be told apart by the game or by
  any member. Their copies are matched in `n` order to the slots in game
  slot order at each opening. A pass, offer or award belongs to the copy
  (`copy_key`), and Give delivers the decided copy from any matching slot of
  that source. The count of copies per source is the invariant: no reopen,
  slot change, reload or handoff can make more copies, fewer copies, or a
  second walk of a decided copy.
- `copy_key` and each copy's state are in the status line (8.9) and the
  outbox, so a reload or a handoff keeps them.
- If the source GUID is missing, or the count of copies the addon sees for
  a source differs from its record in a way it cannot explain (more copies
  than recorded after a decision), the addon holds the copy (8.9).

Ordinary loot: a pending chain slot is excluded from the ordinary
missing-order check in `addon-settlement.ts`, so unrelated loot settles.

### 8.2 The exclusion check

One function, used by the walk, by fallback claims, by Give, on both sides
(addon and bot). A member is excluded from a copy when any is true:
- not eligible in the snapshot;
- `holder` or `unresolved` in the snapshot;
- a holder from a delivery in this raid (any linked character);
- the winner of another copy of this precursor in this raid, delivered or not;
- passed an offer for this copy (any attempt);
- a proven failure for this copy (8.6);
- possession reported at loot open (8.3).

### 8.3 Who is offered

The first member in snapshot order who is not excluded and is present:
- their frozen main is in the roster bound to the `loot_seen` of this loot
  (`install_id:seq`), online or offline;
- if the main is online, the game's candidate list for the slot includes it.
  An offline main in the group is present (decision 5). An online main that
  the list does not include is skipped as "in raid, not lootable at loot open"
  with the time. An empty or missing candidate list skips nobody.

Possession report: each chain-capable addon adds to its presence message
whether `GetItemCount` (bags and bank) shows a `possession_ids` item on the
logged-in character. A report skips that member as "has the item". It is the
member's own client, so it can only exclude that member. It does not write a
holder; the bot DMs the member to declare. A report with no delivery record
opens an incident (a trade the writer did not see).

Fixed at loot open: roster, candidate list, possession.

### 8.4 Events

All carry `raid_id`, `snapshot_id`, `slot_key`, `chain_id`, `attempt`, the
writer `install_id`, `seq` and `rseq`. `rseq` is the raid sequence: each
install counts the events it writes for one raid from 1, separate from its
install-wide `seq`. Craft, guild roster and other raids' events do not use
it, so they cannot make a false gap. Every raid event of a writer (roster,
`loot_seen`, claims, awards, `given`, chain events, handoffs, `raid_end`)
carries `rseq`. The counter is kept in the saved file across `/reload`.

| Kind | Fields |
|---|---|
| `chain_start` | `roster_ref`, `loot_seen_ref` (the candidate list is stored once, in `loot_seen`), `possession` |
| `chain_offer` | `offer_no`, `code`, `member_id`, `main`, `window_sec`, `deadline` (writer clock) |
| `chain_reply` | `offer_no`, `code`, `member_id`, `answer` (`keep`/`pass`), `source` (`addon`/`whisper`), `received_at` |
| `chain_timeout` | `offer_no`, `member_id` |
| `chain_fail` | `member_id`, `evidence` (`left_group` or `offline_at_end`, each with a roster ref and time) |
| `award` (`chain = true`) | `attempt`, `winner_member_id`, `winner`, `walk` |

The bot stores raw whisper text nowhere; it stores the accepted answer, the
offer, the sender and the time. The per-install, per-slot decision merge in
`addon-events.ts` includes a chain path that replays attempts in order.

### 8.5 Offer and pass

- New tags on the raid channel (not `L`). Named in SYNC.md.
- Addon window: "Twisted Bough of the World Tree is yours. You are next on
  the Taldramir list. No credit, no turn. Already have one? Pass. Yours in
  0:47 if you do nothing." Buttons **Keep it**, **Pass this copy**. The
  button sends the offer code; the member never types it.
- When an earlier raid is unreported (9.3), the window and the whisper add:
  "Raid #514 has no loot report yet."
- No compatible addon: the writer whispers "Twisted Bough of the World Tree
  is yours (Taldramir list). Already have one, or don't want this copy?
  Whisper PASS K7QM to me within 60 s. Do nothing to keep it." A whisper
  `PASS <code>` (case and spaces ignored) from the offered main, before the
  writer's deadline for that code, is a pass of that copy. Reply: "You passed
  this copy. Nobody can undo this." A whisper with no code, a wrong code, or
  an expired code: "That code is not open. Whisper PASS K7QM to pass this
  copy. 0:31 left." (or "No offer is open for you." when none is).
- The code (D2): 4 characters from an alphabet with no look-alike
  characters (no 0/O, 1/I/L). The writer makes it at the offer and writes it
  in `chain_offer` before it sends anything, so the outbox keeps it across a
  `/reload` and the status line carries it across a handoff (8.9). It is
  unique among the offers of the raid; the writer draws again on a clash.
  A re-offer after a handoff keeps the same code and gives a new 60 seconds.
- Binding (G5): a pass counts only for the open offer whose code it names,
  from that offer's main, before that offer's deadline. One open offer per
  raid (8.1). A pass is for one copy: the member can be offered a later copy
  (owner decision 4). The bot checks code, sender, and that the reply's `seq`
  falls between the offer and the next transition.
- No officer or proxy pass. No undo. The existing factual-pass and proxy
  controls are off for chain copies. Give is off during an offer.
- After upload the bot DMs each member who passed: "You passed on the Bough
  at 20:41. Tell an officer if you did not." A dispute is an incident.
- All addons show one status line with the full walk state (8.9).

### 8.6 Delivery, custody and failure

- **Final receipt**: a writer `given` with the slot and item to the winner's
  main, after the award. It makes the member a holder at once (8.7).
- **Custody**: the loot master loots the copy to their own bags for a
  disconnected winner. For a chain copy, a `given` to the writer's own
  character records `custody`, not receipt and not a holder, only when
  another member has the pending award. When the loot master is the
  decided winner, the same `given` is the final receipt. The trade to
  the winner is the final receipt. The contract change goes into SYNC.md
  "Deliveries".
- **Proven failure** (then the next member, the failed member excluded):
  `left_group` (a later roster shows the winner out of the group before
  delivery) or `offline_at_end` (the roster at the planned raid end shows the
  winner offline; current online status alone is not proof). A writer change
  is never a failure.
- **Corrective transfer**: when an incident shows that a copy went to the
  wrong member (for example a pass the new writer missed, 8.9), the bot
  computes the correct recipient by replaying the walk of that copy with
  the late fact. Officers cannot pick another recipient. An officer tells
  the two members to trade inside the trade window. The holder records
  change only after the transfer is confirmed: a writer `given` or the
  recipient's /me legendary declaration, and the giver's confirmation. If
  the game no longer permits the trade, the officer records "transfer not
  possible"; the first member stays the holder, and the correct recipient
  keeps their position for that season and eligibility.
- **Wrong receipt**: a `given` to anyone else is an incident. The recipient's
  member (through any linked character) becomes a holder (decision 8). An
  unknown recipient is an incident only.
- **No receipt and no proven failure**: the award stays `unresolved`, shown
  in the record. It excludes the member (G7, G8) until one of these resolves
  it. Time alone never resolves it.
  - **Confirmed receipt**: a writer `given` (also late), or the member's
    declaration with /me legendary. The member becomes a holder.
  - **Confirmed non-receipt**: the member declares with /me legendary that
    they never received this copy, and a GM or Loot & Gear Officer records
    `non_receipt` for the copy with a reason. Allowed only after the evidence
    deadline of the raid, when the trade window has ended. The member's
    addon possession report, when present, is added as evidence. The award
    becomes "not received (confirmed)"; the member is eligible again at their
    position for the active season (unchanged within that season, or their new
    season's position after a season change) from the next freeze. The copy is
    recorded as lost. If a
    receipt of that copy arrives later, the member becomes a holder and an
    incident opens (8.8).
  - Neither party alone can resolve it: the member cannot clear it without
    an officer, and an officer cannot clear it without the member. If the
    member does not answer, the award stays `unresolved`, which is visible
    in the record and the member's status.

### 8.7 Holder at once

When the bot stores a writer's final `given` of a precursor, it writes
`holder` (`delivery`) for the recipient's member, in the same batch. A
`given` from a non-writer install opens an incident only. Settlement and
booking do not affect it. Holder rows, component/chain progress, and unresolved
awards belong to the chain and permanent member identity; they are not tied to
a season and persist across loot seasons.

### 8.8 Late and contradicting facts

- Settlement books a chain copy from the stored facts. A chain copy has no
  ledger, so it needs no chain deadline. Its status is a fold of the facts:
  a late writer `given` to the decided winner changes "unresolved" to
  "delivered, recorded late" with no incident.
- A contradiction (two final receipts of one copy, a second precursor to a
  member, a receipt that differs from the booking) appends a record and opens
  an incident with its own key (`loot-records-store.ts` uses one key per slot;
  a late contradiction must not be hidden by an earlier incident).
- Same normalized facts and same frozen inputs give the same result. Receipt
  times and incident order can differ by upload order; a later raid uses what
  was stored at its freeze, and the snapshot records that.
- Display order of facts that cannot be told apart:
  `(game time, raid planned start, raid id, slot_key, install_id, seq)`.

### 8.9 Reload and handoff

- `/reload`: the writer rebuilds the open offer from its own outbox, including
  acknowledged events (`Store.lua` replays only unacknowledged events;
  the chain needs its own kept record of the open copy).
- Each status line carries the walk state of the raid: the open copy
  (offers with their codes, passes, the winner), the chain winners and
  holders of this raid, and every code used in this raid. It also carries
  the writer's last `rseq`. After **Take over loot**, the new writer
  continues from the last status line it has. A member who passed is
  excluded by the state; a decided winner stays the winner.
- A status line can be stale: a pass reached the old writer after the last
  status line the new writer has. So the new writer never decides an
  inherited open offer by timeout. It writes a renewed `chain_offer` (same
  code, new 60 seconds) on its own outbox before it accepts any reply, and
  tells the member: "The loot master changed. Your Bough offer is open
  again for 60 s. If you passed, pass again." The member's addon resends a
  pass it already sent for that code by itself. Then the walk continues
  normally. If the old writer's upload later shows a pass that the renewed
  offer missed, the bot opens an incident (DETECT); the member can trade
  the Bough on inside the trade window (HUMAN).
- If the new writer loses the status of an open copy, renew its offer with a
  new pass code and a new 60 s window. Use the member of the prior offer
  when the addon knows it. Otherwise, start at the top of the eligible list.
  Exclude known holders and pending awards. Continue the walk for later copies.
- The bot uses the renewed walk for the allocation. The missing status waits
  for the earlier writer's evidence until the evidence deadline or a
  `writer_lost` record. If that evidence agrees, close the incident. If the
  outcome differs, record the incident. Use a corrective trade inside the
  trade window.
- Keep the presence and lootability from the first loot window when a writer
  reopens a copy. The carried status includes this evidence.

### 8.10 Exhausted list and fallback

`Exhausted`: no member passes 8.3. Then the copy gets a one-item prized claim
batch after the walk, under the normal prized rules (the Bough is quality 4,
so the chain marks its precursor as prized on both sides; `qm-items.ts`
does not). Only a main with the class and role for the chain can claim.
The exclusion check (8.2) applies to every claim. A delivery makes
a holder. No claimant: the existing unclaimed-item rule. The bot checks that
each fallback follows an `exhausted` sequence of the same copy. Fallback credit and turns follow the existing rules, including their
settlement-order effects (`addon-two-crew-settlement.test.ts`). They do not
change the current season's fixed Legendary positions, though they contribute
to the closing prized standings that set the next season's opening Prized Main
Spec order.

## 9. Missing reports and stand-ins

### 9.1 End-of-raid record

The writer records `raid_end` when the loot master presses **End raid** or
the group ends. The planned end time does not stop the walk. The record
contains the raid ID, final `rseq`, known handoffs, and copies. Zero copies
is a valid count.

The bot builds the writer history from gated installs. It follows handoffs
in sequence order and uses time to break ties.

A raid is **reported** when all of these conditions apply:

- The last writer has a valid `raid_end` or a `writer_lost` record. A handoff
  closes an earlier writer's term at the recorded `last_rseq`. A returning
  writer continues its own sequence.
- Every sequence through the end of each term passed validation and belongs
  to this raid, or has a recorded gap. The acknowledgement count also counts
  refused events and cannot prove that the report is complete.
- the precursor copies named in the `raid_end` records match the stored
  `loot_seen` copies.
Arrival order does not matter. A `raid_end` alone, or one that arrives
before earlier events, leaves the raid "report incomplete" until the
missing `rseq` fill. An identical duplicate counts once. A conflicting
duplicate (same install and `rseq`, different content) keeps the raid
"report incomplete" and opens an incident. The record shows the missing
`rseq` ranges by install.

**Writer lost before `raid_end`.** Example: writer A disconnects for good
at 21:10. Writer B takes over and finishes the raid. B's `raid_end` names
the handoff and A's last `rseq` as B saw it (say 41). A's PC never uploads.
1. The raid shows "report incomplete: writer A, at least events 1-41
   missing". The last `rseq` B saw is the minimum: A may have written more
   events after B's last status line.
   Nothing waits for it: the walk of later raids runs (D1), and the record
   of later copies says the raid was unreported (9.3).
2. B's events already carry the chain state that B inherited (winners,
   passes, used codes), so the outcome of A's copies is visible. A copy that
   A gave has no receipt yet: its winner is `unresolved` and stays
   excluded (8.6). The bot DMs that winner to declare with /me legendary.
3. Recovery, in order: A's PC uploads later (complete, nothing to do); an
   officer imports A's saved file from any PC (9.2); or, if A's data is
   gone, a GM or Loot & Gear Officer records **writer lost** for install A
   with a reason. That closes A's part of the history with the gap
   recorded. It changes no award, holder or position. An unresolved award
   from A's part is resolved only by 8.6 (confirmed receipt or confirmed
   non-receipt).
   The raid status is then **reported with gap** ("writer A, events 1-41
   and any later events unknown"), never **reconciled**. A raid is
   reconciled only when every writer's events are complete with no
   writer-lost record. A later complete upload from A changes "reported with
   gap" to "reconciled". Data.lua, the record and /loot show the two
   states differently.
4. If A's events arrive after a writer-lost record, they fold in as late
   facts (8.8); a contradiction is an incident.
A writer-lost record is allowed only after the evidence deadline of the
raid. It is the only officer action on report completeness, and it records
a fact (the data is gone), not a decision.

**Unreported** = past the evidence deadline and not reported. A reported
raid with zero copies is a known zero.

### 9.2 Stand-in import

The existing uploader can read a saved file, but the bot refuses another
device for that install (`addon-sync.ts`). A narrow
import: an officer uploads another PC's saved file for one raid. The bot keeps
the original install, `seq`, raid and writer, records the importing officer,
accepts identical events once, and sends contradicting or unverifiable events
to an incident. No credential moves and install ownership does not change.

### 9.3 Unreported raid

- At the deadline the bot posts in the officers channel. It sends one DM to
  each GM and Loot & Gear Officer and to each writer in the report history,
  one per member and raid. A package download does not make a member a
  writer. The text gives the raid ID, crew and date, and says whether the
  report is missing or incomplete. It names the writer, or says that the
  writer is unknown, and gives the recovery actions. A reported raid with
  zero copies is complete and gets no notice. In the loot channel: "If you
  got a Bough in raid #514, tell me with /me legendary."
- A failed notice does not stop raid settlement or allocation. The next
  maintenance run sends it again.
- Every later chain copy record says "decided while raid #514 was
  unreported". The record is permanent, also after the report arrives.
- `Data.lua` lists the unreported raids; the addon shows them to the loot
  master and in the offer (8.5).
- The walk never waits for a report (D1). A missing report gives nobody a way
  to block an allocation. If a later report shows a duplicate delivery, the
  bot records an incident and rewrites nothing (8.8).

## 10. Audit record

```
Twisted Bough of the World Tree, Nythus, Onyx raid Tue Dec 22, attempt 1
 #1  Alder   qualified  absent: in Amber raid #514 (roster 20:38)
 #2  Fern    qualified  on alt Fernleaf (main not in group)
 #3  Birch   qualified  passed (whisper, 20:41:07)
 #4  Cedar   qualified  not eligible: approved role dps (set by Cedar, Dec 20)
 #5  Gale    qualified  in raid, not lootable at loot open (20:40:55)
 #6  Dove    qualified  kept (timeout 20:42:10); delivered 20:42:30
 #7  Ember   recruit    not reached
 Note: decided while raid #514 was unreported.
```

- Absence split by evidence: other raid, on alt, bench mark, left before
  loot, no raid, unknown.
- A count of skips by reason and loot master, so patterns show.
- Role and main changes show who and when.
- Chain rows are excluded from `apps/bot/src/stores/public-store.ts` output. Records are in
  Discord for guild members.

## 11. Commands (chat parity)

Member (`/me legendary`): join, leave, confirm an invite, declare
possession, declare non-receipt of a copy, confirm a transfer, confirm a `holder_void`, see current-season position, tier, eligibility, status.
Read (`/loot legendary`): chains with versions, the current season's list in
walk order (qualified before recruits) with `basis`, every past copy with its
record and notes.
Officer (`/officer loot legendary`, GM or Loot & Gear Officer): publish,
change, retire; invite a member (pending until the member confirms); record
`holder_void` (needs the member's confirmation);
record the activation check; stand-in import (9.2); writer lost (9.1);
`non_receipt` (8.6, needs the member's declaration); corrective transfer
outcome (8.6).
Names go into `chat-parity-map.ts` and `verify/chat-parity.verify.json`.

## 12. Closed raids with rule 32

Old rules replay only for closed raids, by snapshot version. A new raid refuses legacy assignment evidence.
`qm_assignments` is read-only. SyncBus field 17 stays and is always empty, because removing it shifts later fields.
The quality-5 prized rule stays.

## 13. Policy text

Each Legendary uses the starting Prized Main Spec tiebreaker order for the current loot season. In Season 1, this is the original randomized draw. In subsequent seasons, it is the inherited order established from the previous season's closing Prized Main Spec standings.

Legendary priority remains fixed throughout the season. Members who enroll later join the back of the order. Receiving a Legendary through the list does not change credit, turns or priority for another Legendary.

At the beginning of each new loot season, Legendary priority follows the new season's opening Prized Main Spec order. Existing Legendary ownership and chain progress are preserved.

Section 6 also applies to Legendary precursors. If a precursor belongs to a closed season, the loot master sends it to the officers. There is no list offer, fallback or automatic award. Officers record the incident and any confirmed receipt. Neither ledger changes.

1. "Each Legendary uses one guild-wide list shared across both crews in that seasonal order."
2. "Opt in with /me legendary. An officer can invite you, but you are on the
   list only after you confirm. A change counts for a raid only when it is
   made more than 30 minutes before the raid starts."
3. "Qualified members come first, then recruits, in the same order. No
   credit, no turn."
4. "Opting in means you accept. When a copy is offered to you, you have 60
   seconds to pass on that copy: press Pass in the addon, or whisper PASS and
   the code from your offer to the loot master. A pass covers only that copy.
   If the loot master changes during your offer, the offer opens again for
   60 seconds; pass again if you passed. Nobody else can pass for you, and
   nobody may ask you to pass."
5. "Present means your main is in the raid group when the loot opens. A
   disconnect does not cost you the item. You are skipped if you are online
   but the game does not let the loot master give you that item. If you
   leave the group, or are offline when the raid ends, before you get the
   item, it goes to the next person on the list."
6. "When we have a record that you have the item, by any route, you are not
   offered it again. Tell us with /me legendary as soon as you get one. If
   you are offered one you already have, pass. Do not trade a Bough you
   receive unless an officer directs a corrective transfer as part of a
   documented loot incident. The original allocation rules determine the
   correct recipient. Officers cannot select an alternative recipient."
7. "If nobody on the list can take a copy, it becomes a prized drop. The
   normal prized credit and turn rules apply. Only a main with the class
   and role for the chain can claim. A member who passed on that copy,
   already has one, or is still waiting for one cannot claim it."
8. "If a loot report from an earlier raid is missing, the list still runs.
   The record says which report was missing. If you already have the item,
   pass."
9. "The first Taldramir rules take effect at publication. Officers must
   complete the start checks and activate the chain before eligibility
   locks, 30 minutes before the raid. All later changes, retirements and
   new chains take effect 72 hours after publication. These rules never
   change a raid after eligibility locks."
10. "Components are tracked only. Their drops follow the normal loot rules."

Policy page: section 17 of `apps/site/src/content/quartermaster-policy.md` holds the same text. A test compares them.

## 14. Trust limits (stated, not hidden)

- The bot sees the writer's account of a whisper or a click. The game
  authenticates the whisper sender to the writer, not to the bot. An edited
  saved file can invent a pass. Mitigations: the acknowledgement whisper, the
  public status line, the DM after upload, the incident path.
- The winner can trade the Bough to another player at the kill (F1). Software
  cannot stop it. The possession report and the policy line detect and forbid
  it.
- A report that never arrives hides its roster and deliveries. 9.3 makes it
  visible; D1 decides what the walk does.
