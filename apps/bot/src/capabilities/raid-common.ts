import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Operation } from "./contract.ts";

export const ROSTER_PROPOSAL_MINUTES = 30;

export const RaidId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999 }));

export const NO_RAID = "No raid matches that. Read raid_schedule (or guild_facts topic raids for a past raid) for the raid id. Nothing was changed.";

export const OFFICERS_ONLY = { error: "Only current officers and the GM can do this. Nothing was changed." } as const;

export interface OfficerCheck {
  readonly officer: () => Operation<boolean>;
}

export function requireOfficer(jobs: OfficerCheck) {
  return jobs.officer().pipe(Effect.flatMap(allowed => (allowed ? Effect.void : Effect.fail(OFFICERS_ONLY))));
}

export const RaidRef = Schema.Struct({ id: Schema.Number, label: Schema.String });

export const HISTORY_ROLES = ["tank", "healer", "melee", "ranged", "dps"] as const;

export const SIGNUP_STATES = ["in", "late", "reserve", "tentative", "out", "none"] as const;
