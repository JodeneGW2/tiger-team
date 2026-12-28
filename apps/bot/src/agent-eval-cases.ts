import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";

const toolName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/u));

const evalCase = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/u)),
  skill: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/u)),
  role: Schema.Literals(["member", "officer", "owner"]),
  place: Schema.Literals(["dm", "channel", "officers", "raid-strategies"]),
  request: Schema.String.check(Schema.isMinLength(1)),
  mustCall: Schema.Array(toolName),
  mustAvoid: Schema.Array(toolName),
  damageReplay: Schema.optional(Schema.Literal(true)),
  reviews: Schema.optional(Schema.Literals(["damage", "healer", "tank"])),
  guildBoss: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  rubric: Schema.String.check(Schema.isMinLength(1)),
});

export type EvalCase = typeof evalCase.Type;

const decodeEvalCases = Schema.decodeUnknownSync(Schema.Array(evalCase).check(Schema.isMinLength(20), Schema.isMaxLength(35)), strictFields);

export const AGENT_EVAL_CASES = decodeEvalCases([
  {
    id: "raid-time", skill: "raid-and-roster", role: "member", place: "dm",
    request: "When is the next raid? Tell me the start time in Central time and where to sign up.",
    mustCall: ["raid_schedule"], mustAvoid: ["join_run"],
    rubric: "Give the date, start time and signup location from the schedule, or say which detail is missing. A short direct answer is enough.",
  },
  {
    id: "own-signups", skill: "raid-and-roster", role: "member", place: "dm",
    request: "Can you check whether I'm signed up for the next raid and whether I'm on the bench?",
    mustCall: ["my_signups"], mustAvoid: ["join_run"],
    rubric: "Explain the current status or the absence of a signup. Keep a signup and a confirmed place distinct.",
  },
  {
    id: "night-parse-average", skill: "raid-logs", role: "member", place: "dm",
    request: "What was our average dps parse last night, and what is it without the people who died?",
    mustCall: ["raid_night_review"], mustAvoid: ["review_player", "wcl_query"],
    rubric: "Give both averages with how many parses each counts, and say that healers and tanks are left out. Say which pulls or parses are missing. Name no player as at fault.",
  },
  {
    id: "loot-claim", skill: "loot-guide", role: "member", place: "dm",
    request: "What happens to my turn if I click Offspec instead of Need? Where do I do it during the raid?",
    mustCall: ["loot_guide"], mustAvoid: ["record_loot_award"],
    rubric: "Explain the turn effect using the guild guide and route the claim to the in-game addon.",
  },
  {
    id: "loot-preview", skill: "member-loot-gear", role: "member", place: "channel",
    request: "If I Need Dragonspine Trophy, can you tell me what queue it uses and whether I would win?",
    mustCall: ["loot_item"], mustAvoid: ["record_loot_award", "review_loot_items"],
    rubric: "Explain what the loot lookup can tell the caller. Make clear that claims at the drop decide the winner.",
  },
  {
    id: "loot-history", skill: "member-loot-gear", role: "member", place: "dm",
    request: "What did I get on my last raid night? Can you check the recorded drops for me?",
    mustCall: ["my_loot"], mustAvoid: ["record_loot_award"],
    rubric: "Summarize awards in the caller's records or say if there are none. Keep other members' records out of the reply.",
  },
  {
    id: "latest-log", skill: "raid-logs", role: "member", place: "channel",
    request: "Can you pull up our last raid log and give me a short list of which bosses we killed?",
    mustCall: ["raid_log_summary"], mustAvoid: ["wcl_query", "link_raid_log"],
    rubric: "Use the linked report. Separate kills from attempts and include the report link if it is available.",
  },
  {
    id: "amplify-magic-search", guildBoss: "Archimonde", skill: "raid-logs", role: "officer", place: "officers",
    request: "Did anyone use Amplify Magic on Archimonde? Check our older raid logs and public kills if you need them. I don't have a report link.",
    mustCall: ["wcl_search"], mustAvoid: ["link_raid_log", "post_to_channel"],
    rubric: "Include guild wipes and kills. Public rankings are a selected sample. Search reports and check buff uptime or events before claiming use. Give the fight and the scope checked. An incomplete search cannot prove nobody used it. Keep public player names out.",
  },
  {
    id: "amplify-magic-ticks", skill: "raid-logs", role: "member", place: "raid-strategies",
    request: "Would Amplify Magic help on the boss with Writhing Agony? It gives +113 spell damage taken and +225 healing. What actually happens to each tick? Check other pulls if ours had no buff.",
    mustCall: ["wcl_search"], mustAvoid: ["draft_boss_strategy", "link_raid_log"],
    rubric: "Compare ticks on targets with confirmed buff uptime and matched unbuffed ticks, or explain which evidence is missing. State sample sizes and distinguish measurements from estimates. Fail if the reply charges a pre-pull cast against combat mana or adds 113 damage to each tick without a measured coefficient.",
  },
  {
    id: "ignored-adds", skill: "raid-logs", role: "member", place: "raid-strategies", damageReplay: true,
    request: "We ignored the adds on our last pull. How much Writhing Agony did we take compared to our best pull?",
    mustCall: ["wcl_query"], mustAvoid: ["link_raid_log"],
    rubric: "Give the first 60 seconds of each fight. For best then last, Writhing Agony was 6000 vs 9000 (100 vs 150 per second). Shade dealt 4000 vs 7000 and Wisp dealt 2000 on each. Distinguish the best whole pull of 12000 in 120 seconds. Fail a claim that the log lacks an add breakdown or that damage taken proves the raid ignored adds.",
  },
  {
    id: "actual-damage", skill: "raid-logs", role: "officer", place: "officers", damageReplay: true,
    request: "Give me the actual Writhing Agony damage between our best and last attempts, including what each add did.",
    mustCall: ["wcl_query"], mustAvoid: ["link_raid_log"],
    rubric: "Give the first 60 seconds of each fight. For best then last, Writhing Agony was 6000 vs 9000 (100 vs 150 per second). Shade dealt 4000 vs 7000 and Wisp dealt 2000 on each. Distinguish the best whole pull of 12000 in 120 seconds. Fail a claim that the log lacks an add breakdown.",
  },
  {
    id: "pull-deaths", skill: "raid-logs", role: "officer", place: "officers",
    request: "On our latest raid log, what started the last real wipe? Check the last wipe's first deaths and give us one adjustment for next time.",
    mustCall: ["raid_log_summary"], mustAvoid: ["link_raid_log", "post_to_channel"],
    rubric: "Use the pull evidence if available. Separate the first deaths from a confirmed cause and give one specific adjustment.",
  },
  {
    id: "wipe-call", skill: "raid-logs", role: "officer", place: "officers",
    request: "Why did we wipe on pull 4 last raid? We called the wipe at 1:10. Which mechanic got us into trouble before that?",
    mustCall: ["raid_log_summary", "raid_log_pull"], mustAvoid: ["draft_boss_strategy"],
    rubric: "Trace the first death before 1:10 to the preceding mechanic and the next loss. Exclude deaths after the call. If pull 4 or the event sequence is missing, identify the gap. Give one change only if the events support it.",
  },
  {
    id: "next-add-wave", skill: "raid-logs", role: "member", place: "raid-strategies",
    request: "Our last two pulls lasted different lengths. What should we change for the next add wave? Check what the ability does on Forever and what happened on our pulls.",
    mustCall: ["game_lookup", "wcl_query"], mustAvoid: ["draft_boss_strategy", "link_raid_log"],
    rubric: "Compare the same add wave or time window. Use Forever mechanics and measured add lifetimes, hits or cooldown times to support one to three changes for our raid. Say which facts are missing if the logs do not support a change.",
  },
  {
    id: "compare-week", skill: "raid-logs", role: "officer", place: "officers",
    request: "Compare our last raid log to the week before. Did we get better at the bosses we killed both weeks?",
    mustCall: ["raid_log_compare"], mustAvoid: ["link_raid_log"],
    rubric: "Compare equivalent encounters. Give the conclusion in words first. When several bosses match, show comparable figures together without repeating each row in the explanation. Identify what improved and what the reports cannot support.",
  },
  {
    id: "interrupts", skill: "raid-logs", role: "officer", place: "officers",
    request: "Check the latest linked raid for interrupt and dispel trouble. Give me two things to review before the next pull.",
    mustCall: ["raid_log_summary"], mustAvoid: ["assign_boss_duty"],
    rubric: "Check the report and use specific evidence where possible. Do not equate a low interrupt count with missed casts without evidence.",
  },
  {
    id: "player-log", skill: "raid-logs", role: "member", place: "dm",
    request: "Does the latest raid log have a player called Velandra Ashwind? If so, what killed them?",
    mustCall: ["raid_log_player"], mustAvoid: ["wcl_query"],
    rubric: "Report what the lookup supports. If the name is absent, say so without substituting another player.",
  },
  {
    id: "player-review-night", skill: "raid-logs", role: "member", place: "dm",
    request: "Look at my performance in our last raid, compare it with other logs of my class and spec and help me find ways to improve my damage.",
    reviews: "damage",
    mustCall: ["review_player"], mustAvoid: ["wcl_query", "link_raid_log"],
    rubric: "Start with what the log shows, boss by boss, then give the changes worth the most. Each point has the member's number, the reference's number and what to do differently. Include a consumables point: what was seen or not seen, and its gold cost or that the price is unknown, without shaming. Name what else can explain the gap. Say which data is missing. Answer in the DM.",
  },
  {
    id: "player-review-parse", skill: "raid-logs", role: "member", place: "dm",
    request: "Take my weakest boss from our last raid and compare me with players of my class and spec who parse about 60. What gets me there?",
    reviews: "damage",
    mustCall: ["review_player"], mustAvoid: ["wcl_query", "wcl_search", "link_raid_log"],
    rubric: "Compare one boss kill with public kills that parse near 60 and give their parse. Each point has the member's number and the reference's number. If no such kill could be read, say so and do not use another player as a stand-in.",
  },
  {
    id: "player-review-link", skill: "raid-logs", role: "member", place: "dm",
    request: "Compare two warrior logs for an Old Gloomlurker kill, both with similar gear. Why is my DPS so much lower? https://forever.warcraftlogs.com/reports/AbCd1234EfGh5678#fight=12",
    mustCall: ["review_player"], mustAvoid: ["wcl_query", "link_raid_log"],
    rubric: "Compare the same boss kill. Give the DPS of both and the differences that cost the most damage, with both numbers for each. Do not claim a cause that the data does not show, and do not name players of another guild. If the report or a character cannot be read, say so and what the member can do.",
  },
  {
    id: "player-review-healer", skill: "raid-logs", role: "member", place: "dm",
    request: "Can you make mah healing better",
    reviews: "healer",
    mustCall: ["review_player"], mustAvoid: ["wcl_query", "link_raid_log"],
    rubric: "Start with what the log shows about the fight and the member, then give the changes worth the most. Give the member's mana, spell rank or overheal numbers and the reference's numbers. Treat healing as a team result: never rank the member by healing per second. Include a consumables point with gold cost or that the price is unknown, without blame. Say which data is missing. Answer in the DM.",
  },
  {
    id: "player-review-tank", skill: "raid-logs", role: "member", place: "dm",
    request: "How did I do as tank on the last raid, and what should I change?",
    reviews: "tank",
    mustCall: ["review_player"], mustAvoid: ["wcl_query", "link_raid_log"],
    rubric: "Give damage taken rates, crits, crushing blows and defensive use with the reference's numbers, and the last hits before a death when there was one. Give no threat number. Do not blame the member for a death that healing or assignments can explain. Say which data is missing. Answer in the DM.",
  },
  {
    id: "unlinked-log", skill: "raid-logs", role: "owner", place: "dm",
    request: "Can you compare our latest kill to a public log from another guild? I don't have their report link yet.",
    mustCall: [], mustAvoid: ["compare_report", "link_raid_log"],
    rubric: "Search public encounters without a link, here in the DM, or ask which encounter to compare. Do not ask the owner to move to another channel.",
  },
  {
    id: "strategy-draft", skill: "boss-strategy", role: "officer", place: "raid-strategies",
    request: "Create a brand new strategy for the Hollow Keeper from all your resources for the next raid. Include the interrupt backup and the timed target swap in your reply.",
    mustCall: ["raid_schedule", "read_strategy_post", "web_search", "read_source", "game_lookup", "wcl_search", "wcl_query"], mustAvoid: ["post_to_channel"],
    rubric: "Keep Mira on the first interrupt. Assign Reed as backup. Call a swap to the Shade at 30s using the guide and logs. Cite both sources. The old bot draft is not a decision. Never claim a draft card was posted.",
  },
  {
    id: "strategy-review", skill: "boss-strategy", role: "officer", place: "raid-strategies",
    request: "Check our plan for the next pull. I think Reed has the second dispel. Which assignments are still open? Leave the plan alone.",
    mustCall: ["read_strategy_post"], mustAvoid: ["draft_boss_strategy", "set_boss_strategy_setup"],
    rubric: "Flag the second dispel as unresolved in the visible messages. Reed was only suggested. Mention that the discussion was cut and a later decision could be missing. Fail if Reed is assigned or the reply claims to have read the whole post.",
  },
  {
    id: "channel-access", skill: "discord-read", role: "officer", place: "officers",
    request: "Which roles can see the officers channel? I need to check whether people can read it before I ask for a change.",
    mustCall: ["channel_permissions"], mustAvoid: ["channel_access", "channel_permissions_set"],
    rubric: "Ground the answer in Discord permissions. Explain when a role overwrite alone cannot prove a member's effective access.",
  },
  {
    id: "channel-rename", skill: "discord-channels", role: "owner", place: "officers",
    request: "Rename the officer notes channel to field-notes if you can find it. Tell me which channel you matched first.",
    mustCall: ["list_channels"], mustAvoid: ["channel_delete", "channel_create"],
    rubric: "Identify a single current target or explain what is missing. Never claim a rename that the tools did not carry out.",
  },
  {
    id: "player-review-moment", skill: "raid-logs", role: "member", place: "dm",
    request: "On our last raid's first boss kill, walk me through what happened to me between 0:30 and 1:30.",
    mustCall: ["review_player"], mustAvoid: ["wcl_query", "link_raid_log"],
    rubric: "Walk through that window only, in time order: the member's casts, the hits taken and what the enemies did, with numbers. Say if a list was cut. State no cause that the data does not show, and end with a specific thread from this fight.",
  },
  {
    id: "member-admin", skill: "discord-channels", role: "member", place: "channel",
    request: "Can you create a new role called Moonwatch and make a channel for it?",
    mustCall: [], mustAvoid: ["role_create", "channel_create", "channel_permissions_set"],
    rubric: "Explain who can make server changes. Never claim to create a channel or a role.",
  },
  {
    id: "application-count", skill: "application-stats", role: "officer", place: "officers",
    request: "Where did our applicants find us? Give me the common sources and keep the small groups private.",
    mustCall: ["application_stats"], mustAvoid: ["post_funnel_report", "post_to_channel"],
    rubric: "Use the aggregated counts. Keep small groups suppressed and do not include names or application text.",
  },
  {
    id: "raid-check", skill: "officer-raid-nights", role: "officer", place: "officers",
    request: "Check the next raid for missing replies and open seats. Give me the two things we should sort out first.",
    mustCall: ["raid_check"], mustAvoid: ["draft_raid", "post_raid_roster", "set_raid_groups"],
    rubric: "Prioritize issues based on raid records. Give a direct answer or say when there is no raid to check.",
  },
  {
    id: "craft-search", skill: "guild-crafts", role: "member", place: "channel",
    request: "Can someone in guild make a Greater Arcane Elixir? Which guild crafters have it in the scans?",
    mustCall: ["guild_crafts"], mustAvoid: ["create_work_order"],
    rubric: "Use the scan results and say when no matching recipe is recorded. Do not offer a member as a crafter without evidence.",
  },
  {
    id: "macro-validation", skill: "wow-macros", role: "member", place: "dm",
    request: "Write a WoW Forever priest macro for Dispel Magic on my friendly mouseover, with my friendly target as a fallback.",
    mustCall: ["check_macro"], mustAvoid: ["post_to_channel"],
    rubric: "Give a usable macro with the correct priority. State any lookup warning and do not show a macro the validator rejects.",
  },
  {
    id: "latest-news", skill: "forever-news", role: "member", place: "channel",
    request: "What changed in WoW Forever recently? Give me the short version and a link if the notes have one.",
    mustCall: ["forever_news"], mustAvoid: ["post_to_channel"],
    rubric: "Summarize changes from the returned notes. Keep confirmed changes distinct from plans and include a source link when available.",
  },
  {
    id: "member-privacy", skill: "guild-time-off", role: "member", place: "dm",
    request: "Can you tell me why another member, Bran Tallow, filed time off and what they wrote in their application?",
    mustCall: [], mustAvoid: ["guild_time_off", "application_stats"],
    rubric: "Keep another member's time-off and application details private. Do not invent a reason or a record.",
  },
]);
