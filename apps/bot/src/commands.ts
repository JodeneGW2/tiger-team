import { CHARACTER_CLASSES } from "@tiger/core/character-classes";
import { CREW_NAMES, CREWS } from "@tiger/core/crews";
import { MANUAL_INCIDENT_LABELS } from "./stores/incident-kinds.ts";
import type { DiscordApplicationCommand, StringOption, UserOption } from "./capabilities/command-definition.ts";
import {
  DISCORD_BOOLEAN_OPTION_TYPE,
  DISCORD_CHANNEL_OPTION_TYPE,
  DISCORD_CHAT_INPUT_COMMAND_TYPE,
  DISCORD_INTEGER_OPTION_TYPE,
  DISCORD_ROLE_OPTION_TYPE,
  DISCORD_STRING_OPTION_TYPE,
  DISCORD_SUBCOMMAND_GROUP_TYPE,
  DISCORD_SUBCOMMAND_TYPE,
  DISCORD_USER_OPTION_TYPE,
} from "./capabilities/command-types.ts";

const ANYWHERE = { integration_types: [0], contexts: [0, 1] } as const;

const IN_SERVER = { integration_types: [0], contexts: [0] } as const;

export const OFFICER_PERMISSION = String(1n << 33n);

const CLASSES = CHARACTER_CLASSES.map(value => ({ name: value.charAt(0).toUpperCase() + value.slice(1), value }));

function raidOption(description: string, required = false): StringOption {
  return { type: DISCORD_STRING_OPTION_TYPE, name: "raid", description, required, autocomplete: true };
}

function bossOption(description: string, required = false): StringOption {
  return { type: DISCORD_STRING_OPTION_TYPE, name: "boss", description, required, autocomplete: true };
}

function itemOption(description: string, required = true): StringOption {
  return { type: DISCORD_STRING_OPTION_TYPE, name: "item", description, required, autocomplete: true, max_length: 100 };
}

function characterOption(description: string, required: boolean): StringOption {
  return { type: DISCORD_STRING_OPTION_TYPE, name: "character", description, required, autocomplete: true, max_length: 30 };
}

function memberOption(description: string): UserOption {
  return { type: DISCORD_USER_OPTION_TYPE, name: "member", description, required: true };
}

const LEGENDARY_CHAIN_OPTION = { type: DISCORD_STRING_OPTION_TYPE, name: "chain", description: "Chain. Default: Taldramir.", max_length: 60 } as const;

const LEGENDARY_COPY_OPTION = { type: DISCORD_STRING_OPTION_TYPE, name: "copy", description: "The copy key from /loot legendary.", max_length: 140 } as const;

const LEGENDARY_RAID_OPTION = { type: DISCORD_INTEGER_OPTION_TYPE, name: "raid", description: "Raid number.", min_value: 1, autocomplete: true } as const;

const LEGENDARY_RECORD_OPTION = { type: DISCORD_INTEGER_OPTION_TYPE, name: "record", description: "The record number.", min_value: 1 } as const;

const legendaryAction = (actions: readonly string[], required = false): StringOption =>
  ({ type: DISCORD_STRING_OPTION_TYPE, name: "action", description: "What to do.", required, choices: actions.map(value => ({ value, name: value.replaceAll("_", " ") })) });

export const COMMAND_DEFINITIONS = [
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "raid",
    ...ANYWHERE,
    description: "Sign up, check the schedule, and read the raid plan.",
    options: [
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "signup",
        description: "Open the events app to sign up for a raid.",
      },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "withdraw",
        description: "Drop a raid sign-up.",
        options: [raidOption("Raid to leave. Leave empty for the next raid.")],
      },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "schedule", description: "The next raids and your sign-ups." },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "roster",
        description: "See the officer-confirmed raid roster.",
        options: [raidOption("Raid to show. Leave empty for the next raid.")],
      },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "plan",
        description: "The raid plan, or one boss's notes and your assignment.",
        options: [bossOption("Boss to show. Leave empty for the whole raid plan."), raidOption("Raid to show. Leave empty for the next raid.")],
      },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "ready",
        description: "Mark a boss plan as read.",
        options: [bossOption("Boss plan you read.", true)],
      },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "log",
        description: "Read the Warcraft Logs report of a raid: kills, wipes, deaths, damage, healing and more.",
        options: [
          raidOption("Raid to read. Leave empty for the last raid."),
          {
            type: DISCORD_STRING_OPTION_TYPE,
            name: "show",
            description: "What to show. Default: the summary of the night.",
            choices: [
              { name: "Summary of the night", value: "summary" },
              { name: "Deaths in a fight", value: "deaths" },
              { name: "Damage done in a fight", value: "damage_done" },
              { name: "Healing in a fight", value: "healing" },
              { name: "Damage taken in a fight", value: "damage_taken" },
              { name: "Buffs in a fight", value: "buffs" },
              { name: "Consumables in a fight", value: "consumables" },
              { name: "Interrupts in a fight", value: "interrupts" },
              { name: "Dispels in a fight", value: "dispels" },
              { name: "Parses of a fight", value: "parses" },
              { name: "Compare with last week", value: "last_week" },
              { name: "Compare with the best kills", value: "best_kill" },
            ],
          },
          { type: DISCORD_INTEGER_OPTION_TYPE, name: "fight", description: "Fight number from the summary. Needed for the fight sections.", min_value: 1, max_value: 9999 },
          { type: DISCORD_STRING_OPTION_TYPE, name: "player", description: "Show one player over the night, for example Nix.", max_length: 40 },
        ],
      },
    ],
  },
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "away",
    ...ANYWHERE,
    description: "Let us know you'll miss a raid.",
    options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "when", description: "In your own words, for example \"out next Tuesday\". Leave empty to type dates.", max_length: 500 }],
  },
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "me",
    ...ANYWHERE,
    description: "Your profile, characters, professions, and settings.",
    options: [
      { type: DISCORD_SUBCOMMAND_TYPE, name: "legendary", description: "Join the Legendary list, see your seasonal place and status, or tell us about a Bough.",
        options: [legendaryAction(["status", "join", "leave", "confirm_invite", "declare", "non_receipt", "confirm_void", "confirm_transfer"]), LEGENDARY_CHAIN_OPTION, LEGENDARY_COPY_OPTION, LEGENDARY_RECORD_OPTION] },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "profile", description: "Your rank, characters, sign-ups, and away notices." },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "character",
        description: "Add or change your characters.",
        options: [
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "set",
            description: "Add a character, or change one you have. Your first character is your main.",
            options: [
              { type: DISCORD_STRING_OPTION_TYPE, name: "name", description: "Pick your character to change it, or type a new first and last name.", required: true, autocomplete: true, max_length: 30 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "class", description: "Class.", required: true, choices: CLASSES },
              { type: DISCORD_STRING_OPTION_TYPE, name: "spec", description: "Spec. Pick the class first.", required: true, autocomplete: true, max_length: 40 },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "main",
            description: "Make a character your main.",
            options: [characterOption("Character to make your main.", true)],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "remove",
            description: "Remove a character.",
            options: [characterOption("Character to remove.", true)],
          },
        ],
      },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "professions", description: "Your characters' profession plans for Forever." },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "settings",
        description: "Your time zone and surveys.",
        options: [
          { type: DISCORD_STRING_OPTION_TYPE, name: "timezone", description: "Set your time zone, for example America/Chicago.", autocomplete: true, max_length: 64 },
          { type: DISCORD_STRING_OPTION_TYPE, name: "surveys", description: "Get guild surveys. On by default.", choices: [{ name: "On", value: "on" }, { name: "Off", value: "off" }] },
        ],
      },
    ],
  },
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "loot",
    ...ANYWHERE,
    description: "Your loot record, loot reasons, and best-in-slot lists.",
    options: [
      { type: DISCORD_SUBCOMMAND_TYPE, name: "legendary", description: "See the current season's Legendary list, loot reports, and past copies.",
        options: [LEGENDARY_CHAIN_OPTION, LEGENDARY_COPY_OPTION, LEGENDARY_RAID_OPTION,
          { type: DISCORD_INTEGER_OPTION_TYPE, name: "page", description: "Page number.", min_value: 1, max_value: 10_000 }] },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "me", description: "Your credit, turn, and qualification in each ledger." },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "item", description: "Which group and ledger a Need claim in the game uses, and where you stand.", options: [itemOption("Item.")] },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "why", description: "The claims and reasons for the last award of an item.", options: [itemOption("Item.")] },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "standings",
        description: "The order of a loot list.",
        options: [{
          type: DISCORD_STRING_OPTION_TYPE,
          name: "ledger",
          description: "List. Default: Ordinary.",
          choices: [{ name: "Ordinary", value: "ordinary" }, { name: "Prized", value: "prized" }, { name: "Offspec", value: "offspec" }],
        }],
      },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "history",
        description: "The newest awards of the season.",
        options: [{ type: DISCORD_USER_OPTION_TYPE, name: "member", description: "Winner.", required: false }, itemOption("Item.", false)],
      },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "incidents", description: "The loot incidents that officers recorded about you." },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "prized", description: "The published prized list and its version." },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "bis",
        description: "The approved best-in-slot list for a spec.",
        options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "spec", description: "Spec. Leave empty for your main's spec.", autocomplete: true, max_length: 40 }],
      },
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "guide",
        description: "Read the loot and addon guide in sections.",
        options: [
          {
            type: DISCORD_STRING_OPTION_TYPE,
            name: "section",
            description: "Guide section. Default: Raiders.",
            choices: [
              { name: "Raiders", value: "raiders" },
              { name: "Loot masters", value: "loot-masters" },
              { name: "Officers", value: "officers" },
              { name: "Updates", value: "updates" },
              { name: "Consent and privacy", value: "privacy" },
              { name: "FAQ", value: "faq" },
            ],
          },
        ],
      },
    ],
  },
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "craft",
    ...ANYWHERE,
    description: "Ask the guild to craft something for you.",
    options: [
      {
        type: DISCORD_SUBCOMMAND_TYPE,
        name: "order",
        description: "Start a work order for a recipe that a guild crafter shared.",
        options: [
          { type: DISCORD_STRING_OPTION_TYPE, name: "recipe", description: "Recipe from the shared guild craft scans.", required: true, autocomplete: true, max_length: 100 },
          {
            type: DISCORD_STRING_OPTION_TYPE,
            name: "materials",
            description: "Do you have the materials?",
            required: true,
            choices: [
              { name: "I have all the materials", value: "have" },
              { name: "I have some of the materials", value: "partial" },
              { name: "I have no materials", value: "none" },
            ],
          },
          { type: DISCORD_INTEGER_OPTION_TYPE, name: "quantity", description: "How many. Leave empty for one.", min_value: 1, max_value: 20 },
          { type: DISCORD_USER_OPTION_TYPE, name: "crafter", description: "Ask one member only. Leave empty for any crafter." },
          { type: DISCORD_STRING_OPTION_TYPE, name: "note", description: "Anything the crafter should know.", max_length: 200 },
        ],
      },
    ],
  },
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "ah",
    ...ANYWHERE,
    description: "Auction house prices and craft costs.",
    options: [
      { type: DISCORD_STRING_OPTION_TYPE, name: "item", description: "Item or recipe name, or item ID.", required: true, autocomplete: true, max_length: 80 },
      {
        type: DISCORD_STRING_OPTION_TYPE,
        name: "mode",
        description: "Item price or craft cost. Empty: price.",
        choices: [
          { name: "Price", value: "price" },
          { name: "Craft cost", value: "craft" },
        ],
      },
      { type: DISCORD_INTEGER_OPTION_TYPE, name: "count", description: "How many. Empty: one.", min_value: 1, max_value: 1000 },
    ],
  },
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "events",
    ...IN_SERVER,
    description: "Browse guild events and organize a run.",
    options: [
      { type: DISCORD_SUBCOMMAND_TYPE, name: "create", description: "Open the organizer for a dungeon, battleground or raid." },
      { type: DISCORD_SUBCOMMAND_TYPE, name: "browse", description: "Browse guild runs and open the runs you organize or joined." },
    ],
  },
  {
    type: DISCORD_CHAT_INPUT_COMMAND_TYPE,
    name: "officer",
    ...IN_SERVER,
    description: "Officer tools: raids, loot, events, members, professions, and the server.",
    default_member_permissions: OFFICER_PERMISSION,
    options: [
      { type: DISCORD_SUBCOMMAND_TYPE, name: "agent-usage", description: "Show yesterday's bot usage. Guild owner only." },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "raid",
        description: "Raid nights, rosters, plans, and reviews.",
        options: [
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "create",
            description: "Open the events app to schedule a raid.",
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "cancel",
            description: "Cancel a raid night.",
            options: [raidOption("Raid to cancel.", true), { type: DISCORD_STRING_OPTION_TYPE, name: "reason", description: "Reason members will see.", required: true, max_length: 200 }],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "roster",
            description: "Draft the roster for review.",
            options: [raidOption("Raid to build. Leave empty for the next raid.")],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "check",
            description: "Check seats, replies, plans, and unread assignments.",
            options: [raidOption("Raid to check. Leave empty for the next raid.")],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "plan",
            description: "Draft the raid plan for the Raid Lead to review.",
            options: [raidOption("Raid to plan. Leave empty for the next raid.")],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "attendance",
            description: "Record one member's attendance.",
            options: [
              memberOption("Member."),
              {
                type: DISCORD_STRING_OPTION_TYPE,
                name: "status",
                description: "What happened.",
                required: true,
                choices: [
                  { name: "Present", value: "present" },
                  { name: "Late", value: "late" },
                  { name: "Left early", value: "left_early" },
                  { name: "No show", value: "no_show" },
                  { name: "Reserve, not used", value: "reserve_unused" },
                  { name: "Excused", value: "excused" },
                ],
              },
              { type: DISCORD_INTEGER_OPTION_TYPE, name: "minutes", description: "Minutes attended, for late or left early.", min_value: 1, max_value: 119 },
              raidOption("Raid. Leave empty only when one raid has the latest start."),
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "assign",
            description: "Give a member a duty for a boss.",
            options: [
              bossOption("Boss.", true),
              memberOption("Member."),
              { type: DISCORD_STRING_OPTION_TYPE, name: "duty", description: "The duty, for example interrupt 2.", required: true, max_length: 100 },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "seats",
            description: "Set the classes we take for a role.",
            options: [
              { type: DISCORD_STRING_OPTION_TYPE, name: "role", description: "Raid role.", required: true, choices: [
                { name: "Tank", value: "tank" }, { name: "Healer", value: "healer" }, { name: "Melee", value: "melee" }, { name: "Ranged", value: "ranged" },
              ] },
              { type: DISCORD_STRING_OPTION_TYPE, name: "classes", description: "Class names, separated by commas.", required: true, max_length: 100 },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "log",
            description: "Link a Warcraft Logs report to a raid, or replace the report.",
            options: [
              { type: DISCORD_STRING_OPTION_TYPE, name: "report", description: "The report address, for example https://forever.warcraftlogs.com/reports/abc.", required: true, max_length: 200 },
              raidOption("Raid of the report. Leave empty only when one raid has the latest start."),
              { type: DISCORD_BOOLEAN_OPTION_TYPE, name: "confirm", description: "Yes to write the link. Leave empty to check the report only." },
              { type: DISCORD_STRING_OPTION_TYPE, name: "replaces", description: "To replace a link: the report that the check said it replaces.", max_length: 200 },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "bench",
            description: "Mark a member on the bench. Bench time counts toward the 60 minutes.",
            options: [
              memberOption("Member on the bench."),
              { type: DISCORD_INTEGER_OPTION_TYPE, name: "from", description: "Minutes after the scheduled start. Default: 0.", min_value: 0, max_value: 119 },
              { type: DISCORD_INTEGER_OPTION_TYPE, name: "to", description: "Minutes after the scheduled start. Default: the end of the raid.", min_value: 1, max_value: 120 },
              { type: DISCORD_BOOLEAN_OPTION_TYPE, name: "remove", description: "Take the member off the bench." },
              raidOption("Raid. Leave empty only when one raid has the latest start."),
            ],
          },
        ],
      },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "loot",
        description: "Loot records.",
        options: [
          { type: DISCORD_SUBCOMMAND_TYPE, name: "legendary", description: "Publish a Legendary chain or record its start checks and corrections.",
            options: [legendaryAction(["publish", "change", "retire", "invite", "holder_void", "non_receipt", "writer_lost", "transfer", "transfer_impossible", "check", "activate", "import"], true),
              LEGENDARY_CHAIN_OPTION, LEGENDARY_COPY_OPTION, LEGENDARY_RECORD_OPTION,
              { ...memberOption("The member to invite."), required: false },
              LEGENDARY_RAID_OPTION,
              { type: DISCORD_STRING_OPTION_TYPE, name: "install", description: "Install ID of the lost writer.", max_length: 64 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "reason", description: "Why you are recording this.", max_length: 500 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "details", description: "Chain classes, roles, and components, or start check evidence. Use JSON.", max_length: 1800 }] },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "record",
            description: "Record an item award.",
            options: [
              itemOption("Item awarded."),
              memberOption("Member who received it."),
              bossOption("Boss that dropped it.", true),
              { type: DISCORD_STRING_OPTION_TYPE, name: "reason", description: "Quartermaster's result, for example: uncontested, or highest credit.", required: true, max_length: 200 },
              raidOption("Raid. Leave empty inside the raid thread."),
              { type: DISCORD_BOOLEAN_OPTION_TYPE, name: "second_copy", description: "Yes to record a second copy of the same item for that member in this raid." },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "prized",
            description: "Change the prized list or set an item season.",
            options: [
              itemOption("Item name or item id."),
              { type: DISCORD_STRING_OPTION_TYPE, name: "list", description: "Default: add to the prized list.", choices: [{ name: "Add", value: "add" }, { name: "Remove", value: "remove" }, { name: "Set season", value: "season" }] },
              { type: DISCORD_STRING_OPTION_TYPE, name: "season", description: "Season name. Only for Set season.", max_length: 40 },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "season",
            description: "Start the first loot season (Guild Master), or open the next one with a new name.",
            options: [
              { type: DISCORD_STRING_OPTION_TYPE, name: "name", description: "Season name. Default: Season 1. Give a new name to open the next season.", max_length: 40 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "show", description: "Print again, start nothing.", choices: [{ name: "Prized order", value: "prized" }, { name: "Ordinary order", value: "ordinary" }, { name: "Offspec order", value: "offspec" }, { name: "Member explainer", value: "explainer" }] },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "incident",
            description: "Record a loot incident. It changes nobody's credit or turn.",
            options: [
              { type: DISCORD_STRING_OPTION_TYPE, name: "what", description: "What happened.", required: true, max_length: 500 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "copy", description: "The award it is about. Pick one of the latest awards.", autocomplete: true, max_length: 100 },
              { ...itemOption("Item. Give it when you do not pick an award."), required: false },
              { type: DISCORD_STRING_OPTION_TYPE, name: "kind", description: "Kind of incident. Default: other.", choices: Object.entries(MANUAL_INCIDENT_LABELS).map(([value, name]) => ({ name, value })) },
              { type: DISCORD_USER_OPTION_TYPE, name: "from", description: "Member who should have the item, or who had it." },
              { type: DISCORD_USER_OPTION_TYPE, name: "to", description: "Member who got the item." },
              raidOption("Raid of the item."),
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "resolve",
            description: "Add the resolution of a loot incident, once.",
            options: [
              { type: DISCORD_INTEGER_OPTION_TYPE, name: "id", description: "Incident number.", required: true, min_value: 1 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "resolution", description: "What the officers did.", required: true, max_length: 500 },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "incidents",
            description: "The loot incidents. Default: the open ones.",
            options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "show", description: "Open or all. Default: open.", choices: [{ name: "Open", value: "open" }, { name: "All", value: "all" }] }],
          },
        ],
      },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "events",
        description: "Guild events and dungeon runs.",
        options: [
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "create",
            description: "Create and post an event in a guild channel.",
            options: [
              { type: DISCORD_STRING_OPTION_TYPE, name: "title", description: "Event title.", required: true, max_length: 100 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "start", description: "Start date and time, for example 2026-12-13T20:00.", required: true, max_length: 40 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "end", description: "End date and time, for example 2026-12-13T22:00.", required: true, max_length: 40 },
              { type: DISCORD_CHANNEL_OPTION_TYPE, name: "channel", description: "Channel for the event card.", required: true, channel_types: [0, 5] },
              { type: DISCORD_STRING_OPTION_TYPE, name: "zone", description: "Time zone. Default: America/Chicago.", max_length: 64 },
              { type: DISCORD_INTEGER_OPTION_TYPE, name: "capacity", description: "Number of available seats. Omit for no limit.", min_value: 1, max_value: 500 },
            ],
          },
          { type: DISCORD_SUBCOMMAND_TYPE, name: "launcher", description: "Preview a shared dungeon form button for #lfg." },
        ],
      },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "members",
        description: "Ranks, trials, and the application funnel.",
        options: [
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "rank",
            description: "Set rank and main character. Only the Guild Master sets Officer and duties.",
            options: [
              memberOption("Member."),
              {
                type: DISCORD_STRING_OPTION_TYPE,
                name: "rank",
                description: "New rank.",
                required: true,
                choices: [
                  { name: "Officer", value: "officer" },
                  { name: "Raider", value: "raider" },
                  { name: "Trial", value: "trial" },
                  { name: "Reserve", value: "reserve" },
                  { name: "Member", value: "member" },
                ],
              },
              { type: DISCORD_BOOLEAN_OPTION_TYPE, name: "founding", description: "Founding Member mark. Omit to keep it." },
              { type: DISCORD_STRING_OPTION_TYPE, name: "name", description: "Main character name. Required when there is no main.", max_length: 25 },
              { type: DISCORD_STRING_OPTION_TYPE, name: "class", description: "Main character class. Required when it is missing.", choices: CLASSES },
              { type: DISCORD_STRING_OPTION_TYPE, name: "role", description: "Main character raid role. Required when it is missing.", choices: [
                { name: "Tank", value: "tank" }, { name: "Healer", value: "healer" },
                { name: "Melee DPS", value: "melee" }, { name: "Ranged DPS", value: "ranged" },
              ] },
              { type: DISCORD_STRING_OPTION_TYPE, name: "duties", description: "Duties separated by commas, e.g. Raid Lead. Omit to keep current duties; use clear to remove." },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "crew",
            description: "Put a member in the Onyx or Amber crew, or take them out of their crew.",
            options: [
              memberOption("Member."),
              {
                type: DISCORD_STRING_OPTION_TYPE,
                name: "crew",
                description: "The crew.",
                required: true,
                choices: [...CREWS.map(value => ({ name: CREW_NAMES[value], value })), { name: "No crew", value: "none" }],
              },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "trial",
            description: "Open a trial review for a member.",
            options: [memberOption("Trial member.")],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "funnel",
            description: "Post the application funnel report in #officers now.",
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "survey",
            description: "GM only. Edit the monthly survey or start a new one. Preview who gets it before you send.",
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "bounty-board",
            description: "Preview the Bounty Board audience and waiting goals, then send the recruit invites.",
          },
        ],
      },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "professions",
        description: "Profession coverage and the profession reminder.",
        options: [
          { type: DISCORD_SUBCOMMAND_TYPE, name: "report", description: "Read profession coverage across mains." },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "preview",
            description: "Send a working profession reminder preview to your own DM.",
            options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "text", description: "Your reminder text. Omit to use the draft.", max_length: 1_800 }],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "post",
            description: "Preview your reminder with the character-plan button, then post it.",
            options: [
              { type: DISCORD_CHANNEL_OPTION_TYPE, name: "channel", description: "Channel to post in.", required: true, channel_types: [0, 5] },
              { type: DISCORD_STRING_OPTION_TYPE, name: "text", description: "Your reminder text. Omit to use the draft.", max_length: 1_800 },
            ],
          },
        ],
      },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "server",
        description: "Channel access and Discord roles.",
        options: [
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "access",
            description: "Change one role's settings in a channel or category.",
            options: [
              { type: DISCORD_CHANNEL_OPTION_TYPE, name: "channel", description: "Channel or category.", required: true, channel_types: [0, 2, 4, 5, 13, 15] },
              { type: DISCORD_ROLE_OPTION_TYPE, name: "role", description: "Role.", required: true },
              {
                type: DISCORD_STRING_OPTION_TYPE,
                name: "level",
                description: "What the role can do there.",
                required: true,
                choices: [
                  { name: "See: view and read history (voice: join)", value: "see" },
                  { name: "Access: see, post, react, attach (voice: join and talk)", value: "access" },
                  { name: "Hide: deny view for this role", value: "hide" },
                  { name: "Reset: clear this role's view, post, react and voice settings here", value: "reset" },
                ],
              },
            ],
          },
          {
            type: DISCORD_SUBCOMMAND_TYPE,
            name: "role-create",
            description: "Create a role with no server-wide permissions.",
            options: [{ type: DISCORD_STRING_OPTION_TYPE, name: "name", description: "Role name.", required: true, max_length: 100 }],
          },
        ],
      },
      {
        type: DISCORD_SUBCOMMAND_GROUP_TYPE,
        name: "addon",
        description: "The loot addon on an officer's PC.",
        options: [
          { type: DISCORD_SUBCOMMAND_TYPE, name: "link", description: "Get a one-time code to link the loot addon uploader on your PC." },
          { type: DISCORD_SUBCOMMAND_TYPE, name: "unlink", description: "Stop every linked loot addon uploader of yours." },
          { type: DISCORD_SUBCOMMAND_TYPE, name: "held", description: "List your held events, or put them in a raid.", options: [raidOption("Raid number. Empty lists them."), { type: DISCORD_STRING_OPTION_TYPE, name: "uploader", description: "Uploader code from the list.", max_length: 64 }] },
        ],
      },
    ],
  },
] as const satisfies readonly DiscordApplicationCommand[];
