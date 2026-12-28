import { AdminHttpError, AdminPlanError } from "./discord-admin-http.ts";

export const AUDIT_PHRASES = {
  settings_saved: "Discord settings saved.",
  role_choices_saved: "Role choices saved. Discord will match on the next role check.",
  created_no_undo: "Discord settings saved. The new channel or role was found again after a lost answer, and its first state is not known.",
  undone: "Old values restored.",
  nothing_to_undo: "Nothing needed to change.",
  undo_skipped: "Undo skipped this step.",
  see_reply: "See the reply in the request thread.",
  blocked: "A check stopped this step. The reply has details.",
  no_permission: "The bot does not have permission.",
  not_found: "Discord could not find the target.",
  not_accepted: "Discord did not accept the change.",
  discord_problem: "Discord had a problem with the change.",
  changed_outside: "A value changed outside the request.",
  unknown_result: "The result is not known.",
  not_undoable: "This action cannot be undone.",
  in_use: "The new channel or role is in use.",
  check_incomplete: "A check could not finish.",
  not_run: "The change did not run.",
  no_saved_values: "No saved values are available.",
  too_old: "The change is too old to undo.",
} as const;

export type AuditCode = keyof typeof AUDIT_PHRASES;

export function failureCode(error: Error): AuditCode {
  if (error instanceof AdminHttpError) {
    if (error.status === 401 || error.status === 403) return "no_permission";

    if (error.status === 404) return "not_found";

    return error.status === 400 ? "not_accepted" : "discord_problem";
  }

  return error instanceof AdminPlanError ? error.code : "blocked";
}
