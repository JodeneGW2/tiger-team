-- Luacheck configuration for TigerQuartermaster (WoW Forever / 3.3.5 Lua 5.1).
-- Grounded in addon/API-EVIDENCE.md and addon/TigerQuartermaster/.
std = "lua51"

-- Vendored upstream libraries stay unchanged (see addon/TigerQuartermaster/Libs/README.md).
exclude_files = {
    "addon/TigerQuartermaster/Libs/**",
}

-- Addon SavedVariables and external uploader/installer data globals.
globals = {
    "TigerQuartermasterDB",
    "TigerQuartermasterData",
    "TigerQuartermasterCraftsData",
    "TigerQuartermasterStrategies",
    "TigerQuartermasterCalendar",
    "TigerQuartermasterRecapData",
    "TigerQuartermasterLedgerData",
}

-- WoW 3.3.5 / Forever client globals (read-only so accidental writes fail W121/W122).
-- See addon/API-EVIDENCE.md for verified client APIs.
read_globals = {
    -- Core WoW Lua extensions and utilities
    "bit",
    "time",
    "debugstack",
    "GetPhysicalScreenSize",
    "issecretvalue",
    "canaccessvalue",
    "LibStub",
    -- Frame, UI, and slash command globals
    "CreateFrame",
    "CreateFrameWithOptions",
    "GetBuildInfo",
    "SlashCmdList",
    "UIParent",
    "GameFontNormal",
    "GameFontNormalLarge",
    "GameFontHighlightSmall",
    "GameFontHighlight",
    "GameFontHighlightLarge",
    "GameFontDisableSmall",
    -- WoW C_* namespaces and enums
    "C_ChatInfo",
    "C_CombatLog",
    "C_Item",
    "C_PartyInfo",
    "C_SpecializationInfo",
    "C_Spell",
    "C_TooltipInfo",
    "C_TradeSkillUI",
    "C_UnitAuras",
    "Enum",
    -- Legacy and Forever client APIs documented in addon/API-EVIDENCE.md
    "DoReadyCheck",
    "GetActiveTalentGroup",
    "GetCraftDisplaySkillLine",
    "GetCraftInfo",
    "GetCraftName",
    "GetGuildRosterInfo",
    "GetInventoryItemID",
    "GetInventoryItemLink",
    "GetItemCount",
    "GetItemInfo",
    "GetItemInfoInstant",
    "GetLootMethod",
    "GetMasterLootCandidate",
    "GetNormalizedRealmName",
    "GetNumCrafts",
    "GetNumTalentGroups",
    "GetNumTalentTabs",
    "GetNumTradeSkills",
    "GetProfessionInfo",
    "GetProfessions",
    "GetRaidRosterInfo",
    "GetReadyCheckStatus",
    "GetRealmName",
    "GetTalentTabInfo",
    "GetTradeSkillInfo",
    "GetTradeSkillLine",
    "GetWeaponEnchantInfo",
    "GiveMasterLoot",
    "ReloadUI",
    "SendAddonMessage",
    "SetLootMethod",
    "UnitBuff",
    "UnitCastingInfo",
    "UnitChannelInfo",
    "UnitClass",
    "UnitDebuff",
    "UnitFullName",
    "UnitGroupRolesAssigned",
    "UnitHealth",
    "UnitHealthMax",
    "UnitName",
}

-- Keep strict checks on undefined/mutated globals (1xx), unused locals/args/loop vars (2xx),
-- unused assigned values (3xx), same-scope redefinitions and nested-block shadowing (41x, 42x),
-- and unreachable/unbalanced/empty constructs (5xx).
-- Ignore stylistic whitespace/line-length rules (6xx), unused WoW callback/method `self`
-- arguments (212/self), and cross-function upvalue shadowing (431-433).
ignore = {
    "212/self",
    "431",
    "432",
    "433",
    "611",
    "612",
    "613",
    "614",
    "621",
    "631",
}
