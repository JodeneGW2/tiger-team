export interface ProfessionOption {
  readonly code: string;
  readonly label: string;
}

export const PRIMARY_PROFESSIONS: readonly ProfessionOption[] = [
  { code: "alchemy", label: "Alchemy" },
  { code: "blacksmithing", label: "Blacksmithing" },
  { code: "enchanting", label: "Enchanting" },
  { code: "engineering", label: "Engineering" },
  { code: "herbalism", label: "Herbalism" },
  { code: "leatherworking", label: "Leatherworking" },
  { code: "mining", label: "Mining" },
  { code: "skinning", label: "Skinning" },
  { code: "tailoring", label: "Tailoring" },
];

export const SECONDARY_PROFESSIONS: readonly ProfessionOption[] = [
  { code: "cooking", label: "Cooking" },
  { code: "first_aid", label: "First Aid" },
  { code: "fishing", label: "Fishing" },
];

export const UNDECIDED = "undecided";

export const MAX_PRIMARY = 2;

export const COVERAGE_TARGET: readonly string[] = ["blacksmithing", "tailoring", "herbalism", "alchemy", "leatherworking", "cooking"];

export const COVERAGE_MINIMUM = 2;

export const PLAN_STATUSES = ["tentative", "confirmed"] as const;

export type PlanStatus = typeof PLAN_STATUSES[number];

export function professionLabel(code: string): string {
  const known = [...PRIMARY_PROFESSIONS, ...SECONDARY_PROFESSIONS].find(option => option.code === code);

  if (known !== undefined) return known.label;

  return code === UNDECIDED ? "Undecided" : code;
}

export interface PlanChoices {
  readonly primary: readonly string[];
  readonly secondary: readonly string[];
  readonly status: PlanStatus;
  readonly flexible: boolean;
}

export type ChoiceProblem = "invalid_primary" | "invalid_secondary" | "invalid_status" | "invalid_flexible";

export type ParsedChoices =
  | { readonly outcome: "ok"; readonly choices: PlanChoices }
  | { readonly outcome: ChoiceProblem };

function distinctCodes(values: readonly string[], allowed: readonly string[]): readonly string[] | null {
  const codes = values.map(value => value.trim().toLowerCase());

  if (codes.some((code, index) => !allowed.includes(code) || codes.indexOf(code) !== index)) return null;

  return codes;
}

export function parsePlanChoices(input: { readonly primary: readonly string[]; readonly secondary: readonly string[]; readonly status: readonly string[]; readonly flexible: readonly string[] }): ParsedChoices {
  const primary = distinctCodes(input.primary, [...PRIMARY_PROFESSIONS.map(option => option.code), UNDECIDED]);

  if (primary === null || primary.length === 0 || primary.length > MAX_PRIMARY) return { outcome: "invalid_primary" };
  const secondary = distinctCodes(input.secondary, SECONDARY_PROFESSIONS.map(option => option.code));

  if (secondary === null) return { outcome: "invalid_secondary" };
  const status = PLAN_STATUSES.find(value => input.status.length === 1 && value === input.status[0]);

  if (status === undefined) return { outcome: "invalid_status" };

  if (input.flexible.length !== 1 || (input.flexible[0] !== "yes" && input.flexible[0] !== "no")) return { outcome: "invalid_flexible" };

  return { outcome: "ok", choices: { primary, secondary, status, flexible: input.flexible[0] === "yes" } };
}
