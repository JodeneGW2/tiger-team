export interface CommandItem {
  readonly path: string;
  readonly actor: string;
  readonly values?: Readonly<Record<string, string | number | boolean>>;
  readonly channelId?: string;
}

export const STAGE_RETRY_TOKEN = "local-command-signup-retry";

export function stageCommandToken(path: string, index: number): string {
  return path === "raid withdraw" ? STAGE_RETRY_TOKEN : `local-command-${index}`;
}

interface StageCommandInputs {
  readonly gm: string;
  readonly officer: string;
  readonly raider: string;
  readonly trial: string;
  readonly newMember: string;
  readonly trialRole: string;
  readonly eventDate: string;
  readonly awayText: string;
}

export function stageCommandCases({ gm, officer, raider, trial, newMember, trialRole, eventDate, awayText }: StageCommandInputs): readonly CommandItem[] {
  return [
    { path: "events browse", actor: raider },
    { path: "events create", actor: raider },
    { path: "craft order", actor: raider, values: { recipe: "Missing test recipe", materials: "have" } },
    { path: "ah", actor: raider, values: { item: "Flask of the Titans" } },
    { path: "officer events create", actor: officer, values: { title: "Guild event", start: `${eventDate}T20:00`, end: `${eventDate}T22:00`, channel: "1549178922602594564" } },
    { path: "raid signup", actor: raider },
    { path: "raid withdraw", actor: raider, values: { raid: "1" } },
    { path: "away", actor: raider, values: { when: awayText } },
    { path: "raid schedule", actor: raider },
    { path: "raid roster", actor: raider, values: { raid: "1" } },
    { path: "raid plan", actor: raider, values: { raid: "2" } },
    { path: "raid ready", actor: raider, values: { boss: "Boss One" }, channelId: "500000000000000002" },
    { path: "raid log", actor: raider, values: { raid: "1" } },
    { path: "me character set", actor: raider, values: { name: "Gamma Alt", class: "warrior", spec: "arms" } },
    { path: "me character remove", actor: raider, values: { character: "Gamma Alt" } },
    { path: "me character main", actor: raider, values: { character: "Raider Main" } },
    { path: "me professions", actor: raider },
    { path: "officer professions report", actor: officer },
    { path: "officer professions preview", actor: officer },
    { path: "me profile", actor: raider },
    { path: "me settings", actor: raider, values: { timezone: "America/Chicago", surveys: "on" } },
    { path: "loot bis", actor: officer, values: { spec: "Protection" } },
    { path: "officer raid create", actor: officer },
    { path: "officer raid roster", actor: officer, values: { raid: "1" } },
    { path: "officer raid plan", actor: officer, values: { raid: "2" } },
    { path: "officer raid check", actor: officer, values: { raid: "2" } },
    { path: "officer raid cancel", actor: officer, values: { raid: "1", reason: "maintenance" } },
    { path: "officer raid attendance", actor: officer, values: { raid: "2", member: raider, status: "present" } },
    { path: "officer raid log", actor: officer, values: { report: "https://forever.warcraftlogs.com/reports/AbCdEf1234567890", raid: "1" } },
    { path: "officer raid assign", actor: officer, values: { boss: "Boss One", member: raider, duty: "Interrupt lead" }, channelId: "500000000000000001" },
    { path: "officer loot record", actor: officer, values: { item: "Bulwark Shield", member: raider, boss: "Boss One", reason: "upgrade", raid: "3" }, channelId: "500000000000000005" },
    { path: "officer members trial", actor: officer, values: { member: trial } },
    { path: "officer members crew", actor: officer, values: { member: raider, crew: "amber" } },
    { path: "loot me", actor: raider },
    { path: "loot item", actor: raider, values: { item: "Bulwark Shield" } },
    { path: "loot why", actor: raider, values: { item: "Bulwark Shield" } },
    { path: "loot standings", actor: raider, values: { ledger: "prized" } },
    { path: "loot history", actor: raider },
    { path: "me legendary", actor: raider, values: { action: "status" } },
    { path: "loot legendary", actor: raider },
    { path: "officer loot legendary", actor: officer, values: { action: "check" } },
    { path: "loot prized", actor: raider },
    { path: "officer loot prized", actor: officer, values: { item: "Tempest of Chaos" } },
    { path: "officer addon link", actor: officer },
    { path: "officer addon unlink", actor: officer },
    { path: "officer agent-usage", actor: gm },
    { path: "officer addon held", actor: officer },
    { path: "officer loot season", actor: gm },
    { path: "officer members rank", actor: gm, values: { member: newMember, rank: "officer", duties: "recruitment", name: "Recruiter Main", class: "priest", role: "healer" } },
    { path: "officer raid seats", actor: gm, values: { role: "melee", classes: "Rogue, Warrior" } },
    { path: "officer members funnel", actor: officer },
    { path: "officer members survey", actor: gm },
    { path: "officer members bounty-board", actor: officer },
    { path: "officer professions post", actor: officer, values: { channel: "300000000000000003" } },
    { path: "officer server access", actor: officer, values: { channel: "820000000000000004", role: trialRole, level: "see" } },
    { path: "officer server role-create", actor: officer, values: { name: "Stage Helpers" } },
    { path: "officer events launcher", actor: officer },
    { path: "officer raid bench", actor: officer, values: { raid: "2", member: raider, to: 90 } },
    { path: "officer loot incident", actor: officer, values: { item: "Bulwark Shield", what: "Stage check: traded to the wrong player.", kind: "wrong_delivery", to: raider, raid: "2" } },
    { path: "officer loot resolve", actor: officer, values: { id: 1, resolution: "Stage check: traded back." } },
    { path: "officer loot incidents", actor: officer },
    { path: "loot incidents", actor: raider },
    { path: "loot guide", actor: raider, values: { section: "raiders" } },
  ];
}
