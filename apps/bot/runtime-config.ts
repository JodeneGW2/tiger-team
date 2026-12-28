import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownSync(Schema.Struct({
  GITHUB_SHA: Schema.optional(Schema.String),
  TIGER_TEAM_RELEASE_ID: Schema.optional(Schema.String),
  TIGER_TEAM_SITE_REFRESH: Schema.optional(Schema.String),
  TIGER_TEAM_AGENT_EVAL: Schema.optional(Schema.String),
  TIGER_TEAM_GOOGLE_CALENDAR: Schema.optional(Schema.String),
  TIGER_TEAM_WARCRAFT_LOGS: Schema.optional(Schema.String),
  TIGER_TEAM_BLIZZARD_AH: Schema.optional(Schema.String),
  TIGER_TEAM_INCIDENT_FIXER: Schema.optional(Schema.String),
}));

export function runtimeConfig(environment: NodeJS.ProcessEnv = process.env) {
  const values = decode(environment);

  return {
    siteRefresh: values.TIGER_TEAM_SITE_REFRESH === "1",
    releaseId: values.TIGER_TEAM_RELEASE_ID,
    buildVersion: values.GITHUB_SHA ?? "local",
    switches: {
      agentEval: values.TIGER_TEAM_AGENT_EVAL === "1",
      googleCalendar: values.TIGER_TEAM_GOOGLE_CALENDAR === "1",
      warcraftLogs: values.TIGER_TEAM_WARCRAFT_LOGS === "1",
      blizzardAh: values.TIGER_TEAM_BLIZZARD_AH === "1",
      incidentFixer: values.TIGER_TEAM_INCIDENT_FIXER === "1",
    },
  };
}
