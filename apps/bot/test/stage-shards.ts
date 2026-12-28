export const SHARDS = ["all", "mentions", "guild", "apply"] as const;

export type Shard = (typeof SHARDS)[number];

export type StepShard = Exclude<Shard, "all">;

export interface StepSpec {
  readonly name: string;
  readonly needs: readonly string[];
  readonly shards: readonly StepShard[];
}

export const READY = "the stage answers";

export const SEEDED = "the seed loads and the public roster follows ranks and leavers";

export const MENTIONS = "a signed mention is saved and queued, and the officer commands change Discord with an Undo";

export const COMMANDS = "every command answers";

export const APPLICATIONS = "two applications post cards and run the officer flow";

export const PROFESSION_PLAN = "a member sets a profession plan through the native form, edits it, and the officer report counts it";

export const MEMBER_ROLES = "member roles sync and drift is reconciled";

export const AUTOCOMPLETE = "autocomplete suggests the next raids";

export const PREP_DRAFT = "the prep draft Workflow and its approve, edit, stale and refused paths";

export const COMMAND_RECORDS = "the commands wrote their records";

export const RAID_CRON = "the raid cron runs its queue jobs and the review Workflow";

export const PATCHBOT = "PatchBot posts only new Forever news";

export const SEAT_BOARD = "the seat board";

export const FUNNEL = "the funnel report";

export const STEP_SPECS: readonly StepSpec[] = [
  { name: READY, needs: [], shards: ["mentions", "guild", "apply"] },
  { name: SEEDED, needs: [READY], shards: ["mentions", "guild", "apply"] },
  { name: MENTIONS, needs: [SEEDED], shards: ["mentions"] },
  { name: COMMANDS, needs: [SEEDED], shards: ["guild"] },
  { name: PROFESSION_PLAN, needs: [COMMANDS], shards: ["guild"] },
  { name: MEMBER_ROLES, needs: [COMMANDS], shards: ["guild"] },
  { name: AUTOCOMPLETE, needs: [SEEDED], shards: ["guild"] },
  { name: PREP_DRAFT, needs: [COMMANDS], shards: ["guild"] },
  { name: COMMAND_RECORDS, needs: [COMMANDS], shards: ["guild"] },
  { name: APPLICATIONS, needs: [SEEDED], shards: ["apply"] },
  { name: RAID_CRON, needs: [SEEDED], shards: ["mentions"] },
  { name: PATCHBOT, needs: [SEEDED], shards: ["mentions"] },
  { name: SEAT_BOARD, needs: [SEEDED], shards: ["mentions"] },
  { name: FUNNEL, needs: [APPLICATIONS], shards: ["apply"] },
];

export function parseShard(setting: string | undefined): Shard {
  if (setting === undefined || setting === "") return "all";

  const shard = SHARDS.find((name) => name === setting);

  if (shard === undefined) throw new Error(`E2E_SHARD refused: "${setting}". Use one of ${SHARDS.join(", ")}.`);

  return shard;
}

export function stepsOf(shard: Shard): readonly StepSpec[] {
  return shard === "all" ? STEP_SPECS : STEP_SPECS.filter((spec) => spec.shards.some((name) => name === shard));
}

export function specOf(name: string): StepSpec {
  const spec = STEP_SPECS.find((candidate) => candidate.name === name);

  if (spec === undefined) throw new Error(`Unknown end-to-end step: "${name}"`);

  return spec;
}

export function runsStep(shard: Shard, name: string): boolean {
  return stepsOf(shard).some((spec) => spec.name === name);
}
