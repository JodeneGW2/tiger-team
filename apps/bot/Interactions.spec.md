# Guild actions

Keep raid records consistent when an upload or Discord request repeats.

## invariants
- Loot: A replay mismatch must stop settlement and alert officers once.
  over: disputed raid awards
  via: a replay mismatch books nothing and sends the officers one conflict note
  because: The ledger must match the recorded award.
  kinds: none
- Permissions: Allow the guild master to draft a strategy and refuse an officer without raid lead duty.
  over: strategy edits from the game
  via: the GM may draft too, and an officer without the Raid Lead duty is refused with a reason and no post
  because: An officer role alone does not grant permission to change a strategy.
  kinds: none
- Sync: A repeated edit must make only one draft and one post.
  over: repeated uploads
  via: a resend of the same event, or a second sync, makes no second draft and no second post
  because: A retry must preserve the first result.
  kinds: none
- Interactions: Acknowledge decisions before slow work and open forms in the first reply.
  over: Discord buttons and forms
  via: confirm and decision controls acknowledge first, and modal-opening controls answer directly
  because: Discord accepts a form only in the first response.
  kinds: none
- Attendance: Use the recorded raid roster and identify gaps.
  over: past raids with substitutes
  via: raid_attendance gives the recorded names of a past raid by date, with substitutes and gaps, and its count is the guild_facts count
  because: A signup shows a plan. Only the attendance record confirms participation.
  kinds: none
- Attendance history: Say what the record shows and never that someone never raided.
  over: members with no recorded attendance
  via: raid_attendance history picks a ranged DPS from recorded attendance on any character, never from a join date, a signup or a log
  because: A join date, a log or a missing row does not show who raided.
  kinds: none
- Addon reports: Keep the original delivery deadline after a lost acknowledgement.
  over: retries of member reports from the addon bug channel
  via: a lost acknowledgement cannot resend after the automated issue triage duplicate window
  because: A retry must not start a second repair for the same report.
  kinds: none
- Issue reopens: Deliver a reopened issue even if it was recently sent.
  over: reopened production issues
  via: reopening an issue gets a separate automated issue triage run even within five minutes
  because: A new occurrence needs its own investigation.
  kinds: none
- Character names: Apply a confirmed surname change once and keep the same main.
  over: repeated roster and nickname checks
  via: a confirmed surname change reaches the same main, Discord and the roster display once
  because: A Discord alias must not replace the game character.
  kinds: none
- Live report scope: Read only the fights that the live watcher saw, and save no link.
  over: raids with posted live pulls and no linked report
  via: a raid with posted live pulls and no link reads the live report, only its observed fights, and saves no link
  because: A fight that the watcher never saw is not part of this raid's record.
  kinds: none
- Live report group: Leave out the fights of an earlier group on the same report.
  over: live pulls that the watcher skipped before the raid started
  via: live coverage excludes the previous group's fights on the same report
  because: One report can hold two groups. Only the raid's own fights count.
  kinds: none
- Live report conflicts: Refuse the live report when it is not the one report of this raid.
  over: raids with no posted pull, a second report, or a report that another raid owns
  via: the live report is refused when it is not the one report of this noncancelled raid with a posted pull
  because: A guess between two reports would give the raid the wrong log.
  kinds: none
- Live report priority: An explicit link wins over the live report.
  over: raids with a linked report and live pulls from another report
  via: an explicit link wins over the live report
  because: An officer's link is a decision. The live watcher only guesses.
  kinds: none
- Live report retry: A live report alone does not stop the later log link try.
  over: raids with live pulls and no link
  via: maintenance links the log report 20 minutes after a raid, and tries again 2 hours later
  because: The log link must not end on partial live data.
  kinds: none
- Event seat sync: An event signup or withdrawal at the same time clears an officer omission.
  over: member answers that arrive after an officer left the member off the roster
  via: event sync clears an officer omission on a same-time signup
  because: The member's own answer ends the omission, and the seat follows the event place.
  kinds: none
- Event withdrawal: A same-time event withdrawal clears an officer omission and leaves no seat.
  over: member withdrawals after an officer left the member off the roster
  via: event sync clears an officer omission on a same-time withdrawal
  because: A withdrawn member must not stay marked as omitted.
  kinds: none
- Confirmed seats: Keep confirmed main seats and leave reserves waiting.
  over: role limits after confirmation
  via: every seat of a confirmed roster is confirmed whatever the role places say, and a reserve seat waits and takes no place
  because: An automatic promotion must not replace an officer decision.
  kinds: none
- Roster replacement: Remove omitted answers when a new roster replaces the old one.
  over: confirmed event changes
  via: a roster that replaces an earlier one drops the omitted seats and explicit answers at once, and the new seat takes the freed place
  because: The event and the raid record must show the same players.
  kinds: none
- Release versions: Keep the addon version in Discord history at or below the manifest version.
  over: recorded releases
  via: Discord history cannot name an addon version newer than the installed release
  because: Addon updates have in-game notes and do not require a Discord post.
  kinds: none
- Discord lists: Keep complete entries and show the number left out.
  over: long Discord replies
  via: fitRows never cuts a row, whatever the limit
  because: A partial name or link can change what a member reads.
  kinds: none
- Attendance sync: Preserve recorded attendance when the roster changes and sync repeats.
  over: confirmed raid seats
  via: confirmed seats and repeated event sync preserve recorded attendance
  because: A substitute can attend in place of a confirmed player.
  kinds: none
- Card retry: Recover the first card with the same nonce.
  over: lost Discord replies
  via: a lost reply is recovered at once by a repeat with the same nonce: one card, no note to the officers
  because: A retry must not post a second card.
  kinds: none
- Signup opening: Require a receipt for the first card before signups open.
  over: scheduled raid posts
  via: signups need the receipt of the first card: not the clock, not a failed post, not a cleared post time
  because: A scheduled time alone does not prove that the card arrived.
  kinds: none
- Quiet period: Settle a complete raid once after the quiet period.
  over: late uploads
  via: a complete raid settles once after five quiet minutes when the last upload is ten minutes after the end
  because: The last upload can arrive after the raid ends.
  kinds: none
- Closed raid: Keep late awards out of pending loot and alert officers once.
  over: uploads after settlement
  via: an award uploaded after settlement stays out of pending loot and alerts officers once
  because: The books for the raid are closed.
  kinds: none
- Pinned report: Use the pinned report before a link or live pulls.
  over: report selection
  via: a pinned report takes priority over the link and live pulls
  because: An officer can correct the report for a raid.
  kinds: none
- Queue retry: Keep the job available after a queue send fails.
  over: raid maintenance
  via: raid maintenance leaves a created job recoverable after queue send failure
  because: The next run must recover the job.
  kinds: none
- Role summary: Keep the final count after adding the retry marker.
  over: large role updates
  via: the role summary keeps its final count when Discord adds the retry marker
  because: Officers need the number of changes left out.
  kinds: none
- Standing names: Show names as plain text.
  over: loot standings
  via: a member name outside a code block cannot start markdown, and the prized recruits get a heading
  because: A name must not change Discord formatting.
  kinds: none
- Long roster: Keep the raid title, complete names, count and officer result.
  over: large rosters
  via: a large roster keeps the raid, complete names, member count and officer result
  because: An officer must know which raid was posted.
  kinds: none
- Raid count: Count omitted raids separately from reserves.
  over: multiple rosters
  via: a raid that does not fit is counted separately from the reserves
  because: A missing raid and a waiting player need different actions.
  kinds: none
- Fight count: Count only the rows shown in Discord.
  over: partial fight reports
  via: fight counts use only the rows that fit when the API also limits results
  because: The API and Discord can each limit the results.
  kinds: none
- Draft source: Show whether the draft uses an officer list or signups and crew defaults.
  over: rebuilding a stale roster
  via: the proposal card identifies a named roster and a default rebuild after a new signup
  because: Officers must see which list they will confirm.
  kinds: none
- Report selection: Skip ambiguous live reports when looking for the newest readable raid.
  over: default report reads
  via: the default skips a newer raid whose live report is ambiguous and reads the older linked raid
  because: A shared report must not hide an older saved link.
  kinds: none
- Report tools: Use the same readable raid across log tools.
  over: pulls, fights, players and comparisons
  via: the default log tools read the newest readable raid and skip an ambiguous newer one
  because: The answers must refer to the same raid.
  kinds: none
- Explicit report: Keep the newest valid live report and reject an explicit ambiguous raid.
  over: automatic and explicit reads
  via: the default stops at a newer raid with a plain live report, and an explicit ambiguous raid is still refused
  because: An explicit request must not silently change raids.
  kinds: none
- Returning main: Restore the confirmed seat only when the member returns.
  over: Away and a new signup
  via: a confirmed main who marks Away and then signs up again takes the seat back after every sync, while Away holds until then
  because: Role limits must not displace a confirmed main.
  kinds: none
- Later omission: Apply the next confirmed list after a member returns.
  over: repeated confirmations
  via: a main who returned from Away is dropped by a later roster that omits it, and a named reserve who signs up still waits
  because: An earlier seat must not override an omission or a reserve.
  kinds: none
- Optional raid: Use signup order for open optional raids and keep closed seats.
  over: a change to optional signup
  via: a raid that turns optional gives free places to explicit answers that held a reserve seat, in signup order, and a closed raid keeps its seats
  because: A former reserve can take a free place.
  kinds: none
- Immediate allocation: Give an open place to a reserve during the edit itself.
  over: optional raids with no automatic seats
  via: a raid that turns optional frees a reserve answer at once, also when no default seat is left to release
  because: The member must not wait for another sync.
  kinds: none
- Settlement delay: Use a new delayed message for each quiet period and count only real failures.
  over: repeated settlement delays
  via: settlement waits for new uploads without using the delivery retry budget
  because: Routine waits must not exhaust the retry budget.
  kinds: none
- Upload gap: Schedule settlement for new events even when an earlier sequence number is missing.
  over: incomplete uploads
  via: a sync with a gap in the seqs still kicks the settlement of its new events, and the event that fills the gap kicks again
  because: An acknowledgement can stay unchanged while new evidence arrives.
  kinds: none
- Upload duplicate: Skip the job and loot update on a duplicate upload.
  over: same-time resends
  via: a resend of stored events at the same time queues no job, moves no generation and reports no loot write
  because: Repeated requests must not postpone settlement.
  kinds: none
- Upload recovery: Keep the settlement job when the queue refuses it.
  over: failed queue sends
  via: a queue that refuses the kick does not fail the sync, and the job waits for the recovery run
  because: Maintenance checks due raids even if the first queue send fails.
  kinds: none
- Scheduled wake: Count a delayed job as stuck only after its scheduled wake plus the normal timeout.
  over: settlement health checks
  via: a delayed settlement is healthy until its scheduled wake and alerts if the message never arrives
  because: Long raids can keep a settlement waiting for hours.
  kinds: none
- Return timing: Require a newer explicit answer to restore a seat after a withdrawal or absence.
  over: a return after a withdrawal
  via: a return must follow the last withdrawal and requires a newer explicit signup to override an absence on the raid date
  because: An old answer or automatic seat must not undo a later withdrawal or absence.
  kinds: none
- Tool access: Hide officer actions from members in every tool group.
  over: the agent catalog and discovery
  via: removing any group of the real catalog removes exactly its tools from the list and from discovery, and keeps the order of the rest
  because: A member must see only the tools that the server permits.
  kinds: none
- Auction evidence: Build reports from the stored auction result.
  over: auction reads in code mode
  via: code mode reads ah_price through the tool API, and the saved result builds the report
  because: A price must come from the same request.
  kinds: none
- Run recovery: Queue the run by its own ID when the lease expires.
  over: interrupted bot jobs
  via: repair queues the run after the only worker stops and its lease expires
  because: A conversation can contain more than one request.
  kinds: none
- Run privacy: Keep only the fields of the event in the log.
  over: bot delivery logs
  via: a delivery log drops private extra fields and cannot replace the verified run ID
  because: Member text must stay out of operational logs.
  kinds: none
- Log interruption: Stop reading when the caller cancels a Warcraft Logs request.
  over: raid log queries
  via: an interrupt aborts the query in flight, before the reply and while its body is read
  because: A cancelled read must release its connection.
  kinds: none
- QA scope: Only the detail schema may use the QA schema.
  protects: qaSchema in addon-diagnostics.ts
  chokepoint: detailSchema in addon-diagnostics.ts
  because: A QA sample belongs to one error detail.
  kinds: none
- Grouping: QA counters cannot change the sample key.
  over: details with and without counters
  via: a QA is context of the same sample: no new shape, issue or row, and the same fingerprint
  because: One failure must produce one sample.
  kinds: none
- Officer reads by audience: Allow officer private reads only in DMs and officers-only channels.
  over: officer read tools across audiences
  via: officer private reads are allowed in DMs and officers-only channels and refused elsewhere
  because: Officer reads must not leak into member or public channels.
  kinds: none
- Channel read audience: Allow channel message reads only from equal or wider audiences.
  over: cross-channel message reads
  via: read_channel_messages allows equal or wider source audiences and refuses narrower ones
  because: Reading a narrower channel into a wider one leaks private messages.
  kinds: none
- Privacy class on posts: Record officer privacy class on application stats reads and leave the target to the officer.
  over: runs that read application stats before posting
  via: a DM run that read application_stats records officer privacy and can draft for a public channel
  because: The class limits where a preview shows. The officer who presses Post decides the target.
  kinds: none
- Private words stay in: Track private write results so web search cannot carry their words out.
  over: private write tool results followed by web search
  via: a private write result is tracked, so a web search cannot carry its words out
  because: External searches must not expose private guild data.
  kinds: none
- Hidden channel: Refuse channel reads when the calling officer cannot view the channel.
  over: officer reads of hidden channels
  via: an officer cannot read the messages of a channel that the officer cannot view
  because: Officer rank alone does not grant access to hidden channels.
  kinds: none
- Command parity: Map every slash command leaf to a chat tool or an exemption and drop removed leaves.
  over: Discord slash commands and the parity map
  via: every slash command leaf has a chat tool or an exemption, and the map names no leaf that is gone
  because: Chat tools must keep pace with slash commands.
  kinds: none
- Officer tools: Keep mapped command tools aligned with officer and member access.
  over: mapped chat tools for slash commands
  via: each mapped command tool exists, officer commands use officer tools, and member commands use no officer tool
  because: Officer commands must stay restricted and member commands must stay open to members.
  kinds: none
