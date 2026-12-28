# Raid records

Report wrong deliveries once for the booked item, and seat only the members an officer names.

## invariants
- Wrong delivery alert: A late wrong delivery gives the officers one alert, and a repeat gives none.
  over: late wrong deliveries and repeated reports
  via: a late wrong delivery gives the officers one alert, and a repeated report gives none
  because: An officer needs one prompt for one fault, however often the addon repeats the report.
  kinds: none
- Open replacement: Ignore a different item in the same slot while the raid still accepts reports.
  over: a replacement before the raid closes
  via: a Cloak that replaced the booked Shield and was given to another player is no wrong delivery of the Shield, while the raid collects
  because: Officers need alerts only for the booked item.
  kinds: none
- Open delivery: Detect a wrong delivery of the booked item before the raid closes.
  over: a delivery after a different item took the same slot
  via: a Shield that was given to another player after a Cloak replaced it in the slot is a wrong delivery of the Shield, while the raid collects
  because: A later award must not hide a delivery error.
  kinds: none
- Replaced item: Ignore a different item in the same slot after the raid closes.
  over: a Cloak that replaced the booked Shield and then went to another player
  via: a Cloak that replaced the booked Shield and was given to another player is no wrong delivery of the Shield, after the close
  because: A slot can hold a new item. Only the booked item can be delivered wrongly.
  kinds: none
- Booked item: The booked item that goes to another player is a wrong delivery.
  over: a Shield that went to another player after a Cloak replaced it in the slot
  via: a Shield that was given to another player after a Cloak replaced it in the slot is a wrong delivery of the Shield, after the close
  because: The item name decides the delivery, not the slot.
  kinds: none
- Trade note: A trade note of an unclaimed copy is no delivery.
  over: late trade notes of unclaimed copies
  via: a late trade note of an unclaimed copy is no delivery: no incident and no alert
  because: A manual note records what an officer saw. It must not raise an incident or change the books.
  kinds: none
- Manual note: A manual note is no delivery, also to the winner of a claimed award.
  over: manual notes on claimed awards
  via: must fail: a manual note is no delivery, also to the winner of a claimed award
  because: Only a trade that the game observed can deliver an award.
  kinds: none
- First booking: Alert officers once when a single upload reports two recipients.
  over: conflicting reports before settlement
  via: a delivery to the winner and then to another player in one upload books the award and gives the officers one alert
  because: A saved incident must not prevent its first alert.
  kinds: none
- Concurrent assignment: Keep the raid open for a newly assigned award.
  over: assignments during settlement
  via: a held award that an officer assigns while the run closes the raid is not lost: the raid stays open and the next run books it
  because: The next run must include the award.
  kinds: none
- Drop conflict: Retry a drop number conflict without a partial write.
  over: concurrent settlements
  via: a drop id that another settlement took between the read and the write is read again, and nothing is half written
  because: Each award needs its own record.
  kinds: none
- Ledger snapshot: Read the state again if the ledger changes during a read.
  over: settlement state
  via: the state is one snapshot: a ledger change during the read starts the read again
  because: All entries must describe the same point in time.
  kinds: none
- Adjacent raids: Assign events at the start of the second raid to that raid.
  over: consecutive raids without a break
  via: zero-gap back-to-back raids route legacy second-raid events to raid 2 without ambiguity
  because: Older uploads can lack a raid number.
  kinds: none
- Late award: Alert officers once across repeated and concurrent reads.
  over: late awards
  via: a late award gives one alert however often it is uploaded, read again, or read by two runs at once
  because: Each award needs one review.
  kinds: none
- Early close: Keep the same attendance for early and scheduled settlement.
  over: complete uploads
  via: attendance of the early close is the attendance of the deadline close
  because: The time of settlement must not change raid credit.
  kinds: none
- Upload retry: Keep the upload generation and quiet period unchanged on an exact resend.
  over: duplicate uploads
  via: a resend stores nothing, so it does not advance the upload generation or the quiet period
  because: A retry must not delay settlement.
  kinds: none
- Loot window: Use the single raid identified by matching slots in the upload.
  over: overlapping raids
  via: an unbound loot window follows the one raid that bound claims and award of its slot name in the same upload
  because: The loot window identifies the writer.
  kinds: none
- Ambiguous window: Hold a window without a unique raid.
  over: overlapping raids
  via: an unbound loot window stays held when its slots are named by two raids, or by no event of the upload
  because: Officers must resolve conflicting evidence.
  kinds: none
- Upload generation: Advance only the raids that received new events.
  over: mixed batches and same-time retries
  via: the same upload at the same time again stores nothing and does not move the generation or the quiet period
  because: A duplicate must not start a new quiet period.
  kinds: none
- Writer handoff: Check the saved item when the original award disappears and the writer changes.
  over: booked items
  via: a booked Shield whose award vanished is a wrong delivery when the officer who took over gives it to another player while the raid collects
  because: A handoff must not hide a wrong delivery.
  kinds: none
- Separate incidents: Keep both the manual record conflict and the wrong delivery.
  over: simultaneous reports
  via: a manual record and a wrong delivery of the same upload are two incidents with their own causes, and one alert
  because: The two problems need separate reviews.
  kinds: none
- Old incident: Recognize earlier wrong delivery records on retry.
  over: older incident keys
  via: an old wrong delivery incident with the source key of the slot still stops a second one
  because: A release must not repeat old alerts.
  kinds: none
- Assignment receipt: Book delivery to the assignee even when the award lacks a winner name.
  over: assigned items
  via: an assigned Blade with no winner name that its member gets in the same upload is booked, not held
  because: An assignment can identify the recipient.
  kinds: none
- Held deadline: Check delivery to the wrong player against the original deadline.
  over: held items after closure
  via: a held Blade with no winner name is a wrong delivery after the close, and a delivery after its time limit is none
  because: The upload time must not extend the delivery window.
  kinds: none
- Replaced hold: Alert once for a wrong delivery after the slot changes.
  over: held items while collecting
  via: a held Blade that the raid still collects, after a Cloak replaces the slot, is a wrong delivery when it is given to another player inside its time limit: one incident, one alert, none more at the close
  because: The first award still belongs to its assignee.
  kinds: none
- Missing hold: Book a timely delivery of a saved hold even if the original award disappears.
  over: invalidated award evidence
  via: a held Blade that the raid still collects, after the award is invalidated, is booked when it is given to its member inside its time limit
  because: A valid delivery can follow the original upload.
  kinds: none
- Manual conflict: Keep checking delivery after a manual record conflict.
  over: closed raids
  via: a Shield booked with a manual record still gets its wrong delivery incident when it is given to another player after the close
  because: A different incident must not block the alert.
  kinds: none
- Saved assignee: Use the saved assignee when an older hold has no winner name.
  over: held awards from earlier releases
  via: a held Blade with an older row with no winner name is a wrong delivery when it is given to another player while the raid collects, and a booking when its member gets it
  because: The stored member identifies the rightful recipient.
  kinds: none
- Package mismatch: Keep a conflicting raid package on hold.
  over: a bound award and a mismatched loot window
  via: a mismatched raid package on a loot window stays held even with a bound award in the upload
  because: A slot match alone cannot correct an explicit package mismatch.
  kinds: none
- Older manual conflict: Report a wrong delivery even after an older manual conflict was resolved.
  over: existing incident records
  via: a resolved manual incident from an older release does not hide a later wrong delivery
  because: Older releases used one key for both incidents.
  kinds: none
- Receiving character: Save the character that received an unnamed assignment.
  over: repeated delivery reports
  via: an unnamed assignment keeps the actual receiving character when the same delivery is uploaded again
  because: A delivery to the same character must not raise an alert against the same member.
  kinds: none
- Held character: Book the receiving alt when a hold names only a member.
  over: awards that disappear before delivery
  via: an unnamed hold accepts the assigned member's alt after the original award disappears
  because: The main character may not be the recipient.
  kinds: none
- Held alt after close: Do not alert on a delivery to an alt of the assigned member.
  over: late reports of unnamed holds
  via: an unnamed hold reported after close raises no alert for the assigned member's alt
  because: The assignment did not specify a character.
  kinds: none
- Repeated sequence: Advance only the raid that stored the event.
  over: duplicate sequences in one upload
  via: a repeated sequence in one upload advances only the raid that stored it
  because: A discarded event must not delay another raid.
  kinds: none
- Held recipient: Book the item to the linked character that received it.
  over: holds without the original award
  via: a hold that names the main accepts the assigned member's alt after the original award disappears
  because: The main name identifies the member.
  kinds: none
- Late alt delivery: Accept a linked alt of the assigned member.
  over: held assignments after close
  via: a hold that names the main reported after close raises no alert for the assigned member's alt
  because: A delivery to the same member needs no alert.
  kinds: none
- Assignment order: Keep held assignments independent of claim order.
  over: replacement awards with duplicate positions
  via: a duplicate claim position on a replacement cannot block a held assignment
  because: An assigned item has no claim position.
  kinds: none
- Assigned character: Use the character that received the item after the award.
  over: deliveries to absent members
  via: an absent member gets the assignment on the character that received it after the award
  because: An earlier observation cannot confirm the award.
  kinds: none
- Replacement gap: Check the booked item before waiting for missing awards.
  over: replaced bookings
  via: a gap before a replacement cannot delay a wrong delivery alert for a booked item
  because: A gap must not delay a wrong delivery alert.
  kinds: none
- Named roster: A named list seats exactly its names and signs up nobody before Confirm.
  over: named roster drafts across crews
  via: a named list seats exactly the names, across crews, with no fill, no role quota, and no signup until Confirm
  because: An officer's list is the roster. The bot must not add members or change signups early.
  kinds: none
- Stale named signup: Confirm refuses a named draft when a named signup changed after the draft.
  over: named drafts whose named signup changed
  via: Confirm refuses a named draft that went stale when a named signup changes
  because: A late change must not seat a member that the officer did not see.
  kinds: none
- Stale new signup: Confirm refuses a named draft when a member that nobody named signed up after the draft.
  over: named drafts with a new signup from an unnamed member
  via: Confirm refuses a named draft that went stale when a member that nobody named signs up
  because: The officer's list did not include the new signup.
  kinds: none
- Roster opt-out: A member who opts out stays out of every list.
  over: members that an officer omitted and who then opted out
  via: a member who opts out after an officer omitted them stays out of every list
  because: An opt-out ends the omission. Nobody may draft the member back.
  kinds: none
- Late opt-out: A draft-back that predates an opt-out cannot confirm.
  over: draft-backs built before the member opted out
  via: a member who opts out after the draft-back was built makes its Confirm stale
  because: The opt-out is newer than the officer's view.
  kinds: none
