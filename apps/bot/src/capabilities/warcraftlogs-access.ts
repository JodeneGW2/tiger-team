import type { ToolAccess } from "../agent-tool-registry.ts";

const privateRead = { access: "read", who: "member", where: "anywhere", private: true } as const satisfies ToolAccess;

const ownPrivate = { access: "write", who: "member", where: "anywhere", private: true } as const satisfies ToolAccess;

const admin = { access: "write", who: "officer", where: "anywhere", private: false } as const satisfies ToolAccess;

const confirmsOfficer = { access: "write", who: "officer", where: "anywhere", private: true, confirmation: true } as const satisfies ToolAccess;

const heldRaids = "A held raid shows only to an officer in an officers channel or a DM.";

export const WARCRAFT_LOGS_MEMBER_ACCESS = {
  raid_log_summary: { ...privateRead, handler: heldRaids },
  raid_log_fight: { ...privateRead, handler: heldRaids },
  raid_log_pull: { ...privateRead, handler: heldRaids },
  raid_log_player: { ...privateRead, handler: heldRaids },
  raid_log_compare: { ...privateRead, handler: heldRaids },
  wcl_search: privateRead,
  wcl_query: privateRead,
  compare_report: { ...privateRead, handler: heldRaids },
  review_player: { ...privateRead, handler: heldRaids },
  raid_night_review: { ...privateRead, handler: heldRaids },
  save_goal: { ...ownPrivate, where: "dm", handler: heldRaids },
  my_goals: { ...privateRead, where: "dm" },
  drop_goal: { ...ownPrivate, where: "dm" },
} as const satisfies Record<string, ToolAccess>;

export const WARCRAFT_LOGS_OFFICER_ACCESS = {
  link_raid_log: confirmsOfficer,
  live_pull_analysis: admin,
} as const satisfies Record<string, ToolAccess>;

export const WARCRAFT_LOGS_ACCESS = {
  ...WARCRAFT_LOGS_MEMBER_ACCESS,
  ...WARCRAFT_LOGS_OFFICER_ACCESS,
} as const satisfies Record<string, ToolAccess>;

export type WarcraftLogsToolName = keyof typeof WARCRAFT_LOGS_ACCESS;
