import { DUTY_TITLES } from "./stores/rank-policy.ts";

const RANKS: ReadonlyMap<string, string> = new Map([
  ["gm", "Guild Master"],
  ["officer", "Officer"],
  ["raider", "Raider"],
  ["trial", "Trial"],
  ["reserve", "Reserve"],
  ["member", "Member"],
  ["founding", "Founding Member"],
]);

const DUTIES: ReadonlyMap<string, string> = new Map(Object.entries(DUTY_TITLES));

const ROLES: ReadonlyMap<string, string> = new Map([
  ["tank", "Tank"],
  ["healer", "Healer"],
  ["melee", "Melee DPS"],
  ["ranged", "Ranged DPS"],
]);

const SIGNUP_STATES: ReadonlyMap<string, string> = new Map([
  ["in", "Signed up"],
  ["late", "Late"],
  ["tentative", "Tentative"],
  ["reserve", "Reserve"],
  ["out", "Out"],
]);

export function sentenceLabel(value: string): string {
  const words = value.replaceAll("_", " ").trim();

  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function titleLabel(value: string): string {
  return value.trim().split(/\s+/u).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

export function rankLabel(rank: string): string {
  return RANKS.get(rank) ?? sentenceLabel(rank);
}

export function dutyLabel(duty: string): string {
  return DUTIES.get(duty) ?? titleLabel(duty.replaceAll("_", " "));
}

export function roleLabel(role: string): string {
  return ROLES.get(role) ?? sentenceLabel(role);
}

export function signupStateLabel(state: string): string {
  return SIGNUP_STATES.get(state) ?? sentenceLabel(state);
}

export function specClassLabel(spec: string, className: string): string {
  return [spec, className].flatMap(word => word === "" ? [] : [titleLabel(word)]).join(" ");
}

export function minutesLabel(minutes: number): string {
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

const PLAIN_DATE = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });

export function dateLabel(isoDate: string): string {
  const time = Date.parse(`${isoDate}T00:00:00Z`);

  return Number.isNaN(time) ? isoDate : PLAIN_DATE.format(time);
}

export function dutyCode(typed: string): string {
  const words = typed.trim().toLowerCase();

  for (const [code, label] of DUTIES) {
    if (label.toLowerCase() === words) return code;
  }

  return words.replaceAll(" ", "_");
}
