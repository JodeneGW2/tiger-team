import type { AgentToolName } from "../src/agent-tool-registry.ts";

type ChoiceMap = Readonly<Record<string, "parameter" | Readonly<Record<string, AgentToolName>>>>;

export interface Covered {
  readonly tools: readonly [AgentToolName, ...AgentToolName[]];
  readonly choices?: ChoiceMap;
}

export interface Exempt {
  readonly exempt: string;
}

export type Parity = Covered | Exempt;

export const ROLE_CHECKED_IN_TOOL: ReadonlySet<AgentToolName> = new Set(["create_run", "cancel_run"]);

export const COMMAND_PARITY = {
  "raid signup": { tools: ["join_run"] },
  "raid withdraw": { tools: ["join_run"] },
  "raid schedule": { tools: ["raid_schedule", "my_signups"] },
  "raid roster": { tools: ["post_raid_roster", "raid_roster"] },
  "raid plan": { tools: ["raid_plan"] },
  "raid ready": { tools: ["mark_boss_ready"] },
  "raid log": {
    tools: ["raid_log_summary", "raid_log_fight", "raid_log_pull", "raid_log_player", "raid_log_compare"],
    choices: { show: {
      summary: "raid_log_summary", deaths: "raid_log_fight", damage_done: "raid_log_fight", healing: "raid_log_fight", damage_taken: "raid_log_fight", buffs: "raid_log_fight",
      consumables: "raid_log_fight", interrupts: "raid_log_fight", dispels: "raid_log_fight", parses: "raid_log_fight", last_week: "raid_log_compare", best_kill: "raid_log_compare",
    } },
  },
  "away": { tools: ["file_my_time_off", "remove_my_time_off", "my_time_off"] },
  "me legendary": { tools: ["my_legendary"], choices: { action: "parameter" } },
  "me profile": { tools: ["my_characters", "my_signups", "my_time_off"] },
  "me character set": { tools: ["manage_my_characters", "set_my_character_spec"], choices: { class: "parameter" } },
  "me character main": { tools: ["manage_my_characters"] },
  "me character remove": { tools: ["manage_my_characters"] },
  "me professions": { tools: ["my_professions", "update_my_professions"] },
  "me settings": { tools: ["set_my_settings"], choices: { surveys: "parameter" } },
  "loot legendary": { tools: ["legendary_chains"] },
  "loot me": { tools: ["my_loot"] },
  "loot item": { tools: ["loot_item"] },
  "loot why": { tools: ["loot_item"] },
  "loot standings": { tools: ["loot_standings"], choices: { ledger: "parameter" } },
  "loot history": { tools: ["loot_history"] },
  "loot incidents": { tools: ["my_loot_incidents"] },
  "loot prized": { tools: ["prized_loot_list"] },
  "loot bis": { tools: ["bis_list"] },
  "loot guide": { tools: ["loot_guide"], choices: { section: "parameter" } },
  "craft order": { tools: ["create_work_order"], choices: { materials: "parameter" } },
  "ah": { tools: ["ah_price", "craft_cost"], choices: { mode: { price: "ah_price", craft: "craft_cost" } } },
  "events create": { tools: ["create_run"] },
  "events browse": { tools: ["guild_runs"] },
  "officer raid create": { tools: ["create_run"] },
  "officer raid cancel": { tools: ["cancel_run"] },
  "officer raid roster": { tools: ["draft_raid"] },
  "officer raid check": { tools: ["raid_check"] },
  "officer raid plan": { tools: ["draft_raid"] },
  "officer raid attendance": { tools: ["record_attendance"], choices: { status: "parameter" } },
  "officer raid assign": { tools: ["assign_boss_duty"] },
  "officer raid seats": { tools: ["set_class_seats"], choices: { role: "parameter" } },
  "officer raid bench": { tools: ["mark_bench"] },
  "officer raid log": { tools: ["link_raid_log"] },
  "officer loot legendary": { tools: ["manage_legendary_chain"], choices: { action: "parameter" } },
  "officer loot record": { tools: ["record_loot_award"] },
  "officer loot prized": {
    tools: ["review_loot_items", "list_loot_items"],
    choices: { list: { add: "review_loot_items", remove: "review_loot_items", season: "review_loot_items" } },
  },
  "officer loot season": { tools: ["start_loot_season"], choices: { show: "parameter" } },
  "officer loot incident": { tools: ["manage_loot_incident", "loot_incidents"], choices: { kind: "parameter" } },
  "officer loot resolve": { tools: ["manage_loot_incident"] },
  "officer loot incidents": { tools: ["loot_incidents"], choices: { show: "parameter" } },
  "officer events create": { tools: ["create_run"] },
  "officer events launcher": { tools: ["post_events_launcher"] },
  "officer members rank": { tools: ["set_member_rank"], choices: { rank: "parameter", class: "parameter", role: "parameter" } },
  "officer members trial": { tools: ["open_trial_review"] },
  "officer members crew": { tools: ["set_member_crew"], choices: { crew: "parameter" } },
  "officer members funnel": { tools: ["post_funnel_report"] },
  "officer members survey": { tools: ["manage_surveys"] },
  "officer members bounty-board": { exempt: "The invite goes out once, after an officer reads the preview and presses the signed Send button. The recruit form, the claims and the post are buttons in DMs and #lfg. Chat sends and claims nothing here." },
  "officer professions report": { exempt: "Chat serves the same saved-plan report through guild_professions to every active guild member (including social members). The slash command stays under /officer for officers and the GM." },
  "officer professions preview": { tools: ["profession_reminder"] },
  "officer professions post": { tools: ["profession_reminder"] },
  "officer server access": { tools: ["channel_access", "channel_permissions_set"], choices: { level: "parameter" } },
  "officer server role-create": { tools: ["role_create"] },
  "officer addon link": { tools: ["manage_loot_addon"] },
  "officer addon unlink": { tools: ["manage_loot_addon"] },
  "officer agent-usage": { exempt: "The guild owner reads the bot's own token use and eval scores. It is a report about the bot, not a guild action, and the owner also gets it by daily DM." },
  "officer addon held": { tools: ["manage_loot_addon"] },
} satisfies Readonly<Record<string, Parity>>;

export const WEB_PARITY = {
  "/officers/prized view": { tools: ["list_loot_items", "prized_loot_list"] },
  "/officers/prized review": { tools: ["review_loot_items"] },
  "/officers/prized mark_all_ordinary": { tools: ["review_loot_items"] },
  "/officers/prized add_prized": { tools: ["review_loot_items"] },
  "/officers/prized set_season": { tools: ["review_loot_items"] },
  "/officers/prized set_season_all": { tools: ["review_loot_items"] },
  "/officers/addon view": { tools: ["loot_addon_downloads"] },
  "/officers/handbook view": { tools: ["loot_guide"] },
  "/addon view": { tools: ["loot_addon_downloads"] },
  "confirm addon-link": { exempt: "The click confirms a link request that only the browser tab of that PC shows, so chat has no request to confirm. The one-time code of manage_loot_addon (action link) links a PC from chat." },
  "confirm addon-install": { exempt: "The click confirms an install request that only the browser tab of that PC shows, so chat has no request to confirm. The installer page needs no chat step." },
} satisfies Readonly<Record<string, Parity>>;
