import { RAID_RANK_SQL } from "./raid-ranks.ts";

export const ELIGIBLE_ASSIGNMENT_SIGNUP_STATES_SQL = "'in', 'late', 'reserve'";

export interface AssignmentEligibilityOptions {
  readonly requireDutyText?: boolean;
}

export function eligibleAssignmentSql(alias = "a", options: AssignmentEligibilityOptions = {}): string {
  const dutyClause = options.requireDutyText === true ? ` AND ${alias}.role_text IS NOT NULL` : "";

  return `EXISTS (SELECT 1 FROM members AS _am WHERE _am.id = ${alias}.member_id AND _am.left_at IS NULL AND _am.rank IN (${RAID_RANK_SQL}))
    AND EXISTS (SELECT 1 FROM raids AS _ar WHERE _ar.id = ${alias}.raid_id AND _ar.status <> 'cancelled')
    AND EXISTS (SELECT 1 FROM signups AS _as WHERE _as.raid_id = ${alias}.raid_id AND _as.member_id = ${alias}.member_id AND _as.state IN (${ELIGIBLE_ASSIGNMENT_SIGNUP_STATES_SQL}))${dutyClause}`;
}
