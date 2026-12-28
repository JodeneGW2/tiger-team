## separate-facts

- Keep what was asked, what the log showed, and your guess apart. Keep the boss, difficulty, players and time limits that were asked. Start with the cheapest read that covers the question. Leave suspected causes out of the initial filters, and leave out winners and guessed numbers. Narrow by the IDs and times of the results. Test one competing cause on the same phase and time window before you name a cause. If the data cannot tell two causes apart, say so.

## partial-reads

- Check for a cut read: `truncated`, `entriesCompacted`, `aurasCompacted`, `nextPage`, `nextPageTimestamp`, `next` and `status`. Follow the cursors that the answer needs, inside the query budget, or give the window and the sample size.

## partial-limits

- Report gaps in partial data. A null is missing, not zero. A partial read cannot establish a total, a rank or an absence, and cannot rule out a cause.

## no-absence-claims
tools: wcl_query, wcl_events, wcl_table, wcl_search

- Never say that a log lacks data that you did not query. Distinguish an empty result from a query that did not run. An empty result next to a full one is a gap in the data, not a fact about the pull. A missing row does not show that a player did nothing: the log can start after buffs were used.

## trend-limits
tools: night_trend, raid_log_summary, raid_log_compare, compare_earlier, wcl_search

- A trend covers only the pulls that you read. Count distinct pulls and compare the count with the total that the tool gives. Say how many pulls the trend covers and that the others are missing. A selected, capped or ranked sample shows no pattern of the whole night or of all raids, no phase timing, and no scaled total for a shorter fight.

## debuff-attribution
tools: wcl_query, wcl_events

- A debuff table gives uptime and stacks, not who applied it. For an uptime question read the table and stop: add no event query, and make no claim about credit.
- When someone asks who applied or refreshed a debuff, read the events of the one enemy, the one ability and each pull that matters, with every page. Do this before you name anyone, and before you say that the names are not in the log. Match the enemy by its actor id and its instance.
- Report the recorded applier (the source of `applydebuff`) and the recorded refresh source (the source of `refreshdebuff`) apart, and count each for every pull. A recorded source is a fact of the log, not proof of cause. A repeated owner, a repeated refresh source or a cast never shows who made a refresh, because the spell of another player can refresh the aura: a Crusader Strike of another paladin can refresh a Judgement. A question of who kept a debuff up gets the uptime of the table and, apart from it, the recorded appliers and refresh sources. Never say that one player kept it up.
- Count a stack change separately from a new application or a refresh. A cast is not an application. A player who cast the ability and has no applying or refreshing event on this enemy is "cast only": say that the log shows a cast and no recorded effect on this enemy. A cast at another target says nothing about this enemy. Never conclude that a spell had no effect from missing events.
- A source that is missing or not in the actor list is "unknown": say so and never fill it in. Keep the uptime next to the names. Name what is missing: a page you did not read, a pull with no event, an unknown source or a different target.

## add-instances
tools: wcl_query

- Adds of one kind share a game id, and each has an actor id and an instance. Match their summons, deaths, damage and auras by the actor `id` and by `targetInstance` (`sourceInstance` for what they do). A row without the instance can mix two adds. Then say that the adds could not be told apart, and do not claim that an add lived or died.

## discord-change
tools: channel_create, channel_access, role_create, list_channels, guild_settings

- For a server change, check `ok` and the `verified` facts in `changes[]`. Use `created` for a new object and `changeId` to identify the change. On failure, report what `applied` lists and which step failed in `failedStep`. Never claim a failed or uncertain step succeeded. Offer to retry the failed step. Offer to undo earlier changes only if `undo` is available. Use channel and role names and mention #bot-log.
