import type { D1Database } from "@tiger/core/d1-types";
import { nonNegativeInt } from "@tiger/core/schema";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { assertActor } from "./actor.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import type { Actor } from "./jobs-store.ts";
import {
  type ProfessionOption,
  PRIMARY_PROFESSIONS,
  SECONDARY_PROFESSIONS,
  UNDECIDED,
  COVERAGE_TARGET,
  COVERAGE_MINIMUM,
  PLAN_STATUSES,
  type PlanChoices,
  parsePlanChoices,
} from "./profession-policy.ts";

const RAID_RANKS_SQL = "('gm', 'officer', 'raider', 'founding', 'trial', 'reserve')";

const ACTIVE_MEMBER_SQL = "left_at IS NULL";

export interface PlanCharacter {
  readonly id: number;
  readonly name: string;
  readonly className: string;
  readonly spec: string;
  readonly isMain: boolean;
  readonly hasPlan: boolean;
}

export interface ProfessionPlan extends PlanChoices {
  readonly revision: number;
  readonly updatedAt: string;
}

export interface PlanView {
  readonly character: PlanCharacter;
  readonly plan: ProfessionPlan | null;
}

export type PlanSaveOutcome = "created" | "updated" | "unknown_character" | "stale" | "invalid_choices";

export interface PlanSaveInput {
  readonly characterId: number;
  readonly revision: number;
  readonly choices: PlanChoices;
  readonly now: string;
  readonly toolCall?: {
    readonly requestId: string;
    readonly callId: string;
    readonly arguments: string;
    readonly result: string;
  } | undefined;
}

export interface SaveProfessionPlanOptions {
  readonly onBatchDispatch?: () => void;
}

export interface ProfessionCount {
  readonly code: string;
  readonly label: string;
  readonly slot: "primary" | "secondary";
  readonly mains: number;
  readonly characters: number;
}

export interface ProfessionPlanGap {
  readonly name: string;
  readonly display_name: string;
  readonly isMain: boolean;
}

export interface ProfessionReport {
  readonly plannedCharacters: number;
  readonly plannedMains: number;
  readonly undecidedCharacters: number;
  readonly flexibleCharacters: number;
  readonly mainsWithoutPlan: number;
  readonly missingMainPlans: readonly ProfessionPlanGap[];
  readonly undecidedPlans: readonly ProfessionPlanGap[];
  readonly counts: readonly ProfessionCount[];
  readonly shortages: readonly ProfessionCount[];
}

export type ProfessionReportRead =
  | { readonly status: "ok"; readonly report: ProfessionReport }
  | { readonly status: "denied" };

export interface ProfessionToolCallRow {
  readonly requester_id: string;
  readonly arguments: string;
  readonly result: string;
}

export class ProfessionStoreError extends Data.TaggedError("ProfessionStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const storeFailure = (operation: string, reason: string): D1Failed =>
  new D1Failed({ operation, cause: new ProfessionStoreError({ operation, reason }) });

type CharacterRow = {
  readonly id: number;
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly spec: string;
  readonly is_main: number;
  readonly has_plan: number;
};

type PlanRow = CharacterRow & {
  readonly status: string | null;
  readonly flexible: number | null;
  readonly revision: number | null;
  readonly updated_at: string | null;
};

type EntryRow = {
  readonly slot: string;
  readonly profession: string;
};

const ToolCallRowSchema = Schema.Struct({
  requester_id: Schema.String,
  arguments: Schema.String,
  result: Schema.String,
});

const decodeToolCallRow = Schema.decodeUnknownSync(ToolCallRowSchema);

const guardedReportRow = Schema.Struct({
  authorized: Schema.Literal(1),
  kind: Schema.Literals(["total", "missing", "undecided", "count"]),
  character_id: Schema.NullOr(Schema.Int),
  first_name: Schema.NullOr(Schema.String),
  last_name: Schema.NullOr(Schema.String),
  display_name: Schema.NullOr(Schema.String),
  is_main: Schema.NullOr(Schema.Literals([0, 1])),
  profession: Schema.NullOr(Schema.String),
  slot: Schema.NullOr(Schema.Literals(["primary", "secondary"])),
  planned: Schema.NullOr(nonNegativeInt),
  mains: Schema.NullOr(nonNegativeInt),
  flexible: Schema.NullOr(nonNegativeInt),
  characters: Schema.NullOr(nonNegativeInt),
});

const decodeGuardedReportRow = Schema.decodeUnknownOption(guardedReportRow);

const REPORT_COLUMNS = "kind, character_id, first_name, last_name, display_name, is_main, profession, slot, planned, mains, flexible, characters";

const GUARDED_REPORT_SQL = `
  WITH caller AS (
    SELECT 1 AS ok
    FROM members
    WHERE id = ? AND ${ACTIVE_MEMBER_SQL}
  ),
  active AS (
    SELECT p.character_id, c.first_name, c.last_name, m.display_name, c.is_main, p.flexible
    FROM profession_plans AS p
    JOIN characters AS c ON c.id = p.character_id AND c.archived_at IS NULL
    JOIN members AS m ON m.id = c.member_id AND m.left_at IS NULL
    WHERE EXISTS (SELECT 1 FROM caller)
  ),
  totals AS (
    SELECT
      'total' AS kind,
      NULL AS character_id,
      NULL AS first_name,
      NULL AS last_name,
      NULL AS display_name,
      NULL AS is_main,
      NULL AS profession,
      NULL AS slot,
      COUNT(a.character_id) AS planned,
      COALESCE(SUM(a.is_main), 0) AS mains,
      COALESCE(SUM(a.flexible), 0) AS flexible,
      NULL AS characters
    FROM caller
    LEFT JOIN active AS a ON 1 = 1
    GROUP BY caller.ok
  ),
  missing AS (
    SELECT
      'missing' AS kind,
      c.id AS character_id,
      c.first_name,
      c.last_name,
      m.display_name,
      c.is_main,
      NULL AS profession,
      NULL AS slot,
      NULL AS planned,
      NULL AS mains,
      NULL AS flexible,
      NULL AS characters
    FROM members AS m
    JOIN characters AS c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
    LEFT JOIN profession_plans AS p ON p.character_id = c.id
    WHERE EXISTS (SELECT 1 FROM caller)
      AND m.left_at IS NULL
      AND m.rank IN ${RAID_RANKS_SQL}
      AND p.character_id IS NULL
  ),
  undecided AS (
    SELECT
      'undecided' AS kind,
      a.character_id,
      a.first_name,
      a.last_name,
      a.display_name,
      a.is_main,
      NULL AS profession,
      NULL AS slot,
      NULL AS planned,
      NULL AS mains,
      NULL AS flexible,
      NULL AS characters
    FROM active AS a
    WHERE EXISTS (
      SELECT 1
      FROM profession_plan_entries AS e
      WHERE e.character_id = a.character_id AND e.profession = ?
    )
  ),
  counts AS (
    SELECT
      'count' AS kind,
      NULL AS character_id,
      NULL AS first_name,
      NULL AS last_name,
      NULL AS display_name,
      NULL AS is_main,
      e.profession,
      e.slot,
      NULL AS planned,
      COALESCE(SUM(a.is_main), 0) AS mains,
      NULL AS flexible,
      COUNT(*) AS characters
    FROM active AS a
    JOIN profession_plan_entries AS e ON e.character_id = a.character_id
    GROUP BY e.profession, e.slot
  )
  SELECT
    1 AS authorized,
    entry.kind,
    entry.character_id,
    entry.first_name,
    entry.last_name,
    entry.display_name,
    entry.is_main,
    entry.profession,
    entry.slot,
    entry.planned,
    entry.mains,
    entry.flexible,
    entry.characters
  FROM caller
  JOIN (
    SELECT ${REPORT_COLUMNS} FROM totals
    UNION ALL
    SELECT ${REPORT_COLUMNS} FROM missing
    UNION ALL
    SELECT ${REPORT_COLUMNS} FROM undecided
    UNION ALL
    SELECT ${REPORT_COLUMNS} FROM counts
  ) AS entry ON 1 = 1
  ORDER BY
    CASE entry.kind WHEN 'total' THEN 0 WHEN 'missing' THEN 1 WHEN 'undecided' THEN 2 ELSE 3 END,
    entry.display_name COLLATE NOCASE,
    entry.first_name COLLATE NOCASE,
    entry.last_name COLLATE NOCASE,
    entry.character_id,
    entry.slot,
    entry.profession
`;

const OWNED_CHARACTER = `
  FROM characters AS c
  JOIN members AS m ON m.id = c.member_id AND m.left_at IS NULL
  LEFT JOIN profession_plans AS p ON p.character_id = c.id
  WHERE c.member_id = ? AND c.archived_at IS NULL
`;

function parseReportRows(rawRows: readonly typeof guardedReportRow.Encoded[]): Result.Result<ProfessionReport, string> {
  let totals: { readonly planned: number; readonly mains: number; readonly flexible: number } | null = null;
  let undecidedMains = 0;
  const missingMainPlans: ProfessionPlanGap[] = [];
  const undecidedPlans: ProfessionPlanGap[] = [];
  const seenMissing = new Set<number>();
  const seenUndecided = new Set<number>();
  const tallies = new Map<string, { readonly mains: number; readonly characters: number }>();

  for (const raw of rawRows) {
    const parsed = decodeGuardedReportRow(raw);

    if (Option.isNone(parsed)) return Result.fail("Profession report read returned an unverified row");
    const row = parsed.value;

    if (row.kind === "total") {
      if (
        totals !== null
        || row.planned === null || row.mains === null || row.flexible === null
        || row.character_id !== null || row.first_name !== null || row.last_name !== null
        || row.display_name !== null || row.is_main !== null || row.profession !== null
        || row.slot !== null || row.characters !== null
        || row.mains > row.planned || row.flexible > row.planned
      ) {
        return Result.fail("Profession report read returned an invalid totals row");
      }

      totals = { planned: row.planned, mains: row.mains, flexible: row.flexible };
      continue;
    }

    if (row.kind === "missing" || row.kind === "undecided") {
      if (
        row.character_id === null || row.first_name === null || row.last_name === null
        || row.display_name === null || row.is_main === null
        || row.profession !== null || row.slot !== null || row.planned !== null
        || row.mains !== null || row.flexible !== null || row.characters !== null
      ) {
        return Result.fail(`Profession report read returned an incomplete ${row.kind} row`);
      }

      if (seenMissing.has(row.character_id) || seenUndecided.has(row.character_id)) {
        return Result.fail(`Profession report read returned a duplicate or conflicting ${row.kind} character`);
      }

      const gap: ProfessionPlanGap = {
        name: `${row.first_name} ${row.last_name}`,
        display_name: row.display_name,
        isMain: row.is_main === 1,
      };

      if (row.kind === "missing") {
        if (row.is_main !== 1) return Result.fail("Profession report read returned a non-main missing plan");
        seenMissing.add(row.character_id);
        missingMainPlans.push(gap);
      } else {
        seenUndecided.add(row.character_id);
        undecidedPlans.push(gap);

        if (row.is_main === 1) undecidedMains += 1;
      }

      continue;
    }

    if (
      row.profession === null || row.slot === null || row.mains === null || row.characters === null
      || row.character_id !== null || row.first_name !== null || row.last_name !== null
      || row.display_name !== null || row.is_main !== null || row.planned !== null || row.flexible !== null
      || row.mains > row.characters
    ) {
      return Result.fail("Profession report read returned an incomplete count row");
    }

    const key = `${row.slot}:${row.profession}`;

    if (tallies.has(key)) return Result.fail("Profession report read returned a duplicate count row");
    tallies.set(key, { mains: row.mains, characters: row.characters });
  }

  if (totals === null) return Result.fail("Profession report read returned no totals row");

  if (undecidedPlans.length > totals.planned || undecidedMains > totals.mains) {
    return Result.fail("Profession report read returned undecided rows exceeding totals");
  }

  for (const tally of tallies.values()) {
    if (tally.characters > totals.planned || tally.mains > totals.mains) {
      return Result.fail("Profession report read returned counts exceeding totals");
    }
  }

  const count = (option: ProfessionOption, slot: "primary" | "secondary"): ProfessionCount => {
    const tally = tallies.get(`${slot}:${option.code}`);

    return { code: option.code, label: option.label, slot, mains: tally?.mains ?? 0, characters: tally?.characters ?? 0 };
  };

  const counts = [...PRIMARY_PROFESSIONS.map(option => count(option, "primary")), ...SECONDARY_PROFESSIONS.map(option => count(option, "secondary"))];

  return Result.succeed({
    plannedCharacters: totals.planned,
    plannedMains: totals.mains,
    undecidedCharacters: undecidedPlans.length,
    flexibleCharacters: totals.flexible,
    mainsWithoutPlan: missingMainPlans.length,
    missingMainPlans,
    undecidedPlans,
    counts,
    shortages: counts.filter(entry => COVERAGE_TARGET.includes(entry.code) && entry.mains < COVERAGE_MINIMUM),
  });
}

function toCharacter(row: CharacterRow): PlanCharacter {
  return { id: row.id, name: `${row.first_name} ${row.last_name}`, className: row.class, spec: row.spec, isMain: row.is_main === 1, hasPlan: row.has_plan === 1 };
}

function slotCodes(entries: readonly EntryRow[], slot: "primary" | "secondary", catalog: readonly ProfessionOption[]): readonly string[] {
  const order = (code: string): number => code === UNDECIDED ? catalog.length : catalog.findIndex(option => option.code === code);

  return entries.flatMap(entry => entry.slot === slot ? [entry.profession] : []).sort((left, right) => order(left) - order(right));
}

function toPlan(row: PlanRow, entries: readonly EntryRow[]): Result.Result<ProfessionPlan | null, string> {
  const status = PLAN_STATUSES.find(value => value === row.status);

  if (status === undefined || row.revision === null || row.updated_at === null) return Result.succeed(null);

  const parsed = parsePlanChoices({
    primary: slotCodes(entries, "primary", PRIMARY_PROFESSIONS),
    secondary: slotCodes(entries, "secondary", SECONDARY_PROFESSIONS),
    status: [status],
    flexible: [row.flexible === 1 ? "yes" : "no"],
  });

  if (parsed.outcome !== "ok" || (row.flexible !== 0 && row.flexible !== 1) || row.revision < 1) return Result.fail("Invalid saved profession plan");

  return Result.succeed({ ...parsed.choices, revision: row.revision, updatedAt: row.updated_at });
}

export class ProfessionStore extends Context.Service<ProfessionStore, {
  readonly characters: (actor: Actor) => Effect.Effect<readonly PlanCharacter[], D1Failed>;
  readonly view: (actor: Actor, characterId: number) => Effect.Effect<PlanView | null, D1Failed>;
  readonly save: (actor: Actor, input: PlanSaveInput, options?: SaveProfessionPlanOptions) => Effect.Effect<PlanSaveOutcome, D1Failed>;
  readonly report: (actor: Actor) => Effect.Effect<ProfessionReportRead, D1Failed>;
  readonly readToolCallReceipt: (requestId: string, callId: string) => Effect.Effect<ProfessionToolCallRow | null, D1Failed>;
}>()("tiger/bot/ProfessionStore") {
  static layer(db: D1Database): Layer.Layer<ProfessionStore> {
    return Layer.succeed(ProfessionStore, ProfessionStore.of({
      characters: actor => tryD1("profession.characters", async () => {
        assertActor(actor);

        const rows = await db.prepare(`
        SELECT c.id, c.first_name, c.last_name, c.class, c.spec, c.is_main, (p.character_id IS NOT NULL) AS has_plan
        ${OWNED_CHARACTER}
        ORDER BY c.is_main DESC, c.first_name, c.last_name, c.id
        LIMIT 25
      `).bind(actor.member_id).all<CharacterRow>();

        return rows.results.map(toCharacter);
      }),

      view: (actor, characterId) => tryD1("profession.view", async () => {
        assertActor(actor);

        const row = await db.prepare(`
        SELECT c.id, c.first_name, c.last_name, c.class, c.spec, c.is_main, (p.character_id IS NOT NULL) AS has_plan,
          p.status, p.flexible, p.revision, p.updated_at
        ${OWNED_CHARACTER} AND c.id = ?
      `).bind(actor.member_id, characterId).first<PlanRow>();

        if (row === null) return null;
        const entries = await db.prepare("SELECT slot, profession FROM profession_plan_entries WHERE character_id = ? ORDER BY slot, profession").bind(characterId).all<EntryRow>();

        return { row, entries: entries.results };
      }).pipe(Effect.flatMap(loaded => {
        if (loaded === null) return Effect.succeed(null);
        const plan = toPlan(loaded.row, loaded.entries);

        if (Result.isFailure(plan)) return Effect.fail(storeFailure("profession.view", plan.failure));

        return Effect.succeed({ character: toCharacter(loaded.row), plan: plan.success });
      })),

      save: (actor, input, options) => tryD1("profession.save", async () => {
        assertActor(actor);
        const parsed = parsePlanChoices({ ...input.choices, status: [input.choices.status], flexible: [input.choices.flexible ? "yes" : "no"] });

        if (parsed.outcome !== "ok" || !Number.isSafeInteger(input.revision) || input.revision < 0) return { kind: "done" as const, outcome: "invalid_choices" as const };
        const owned = await db.prepare(`SELECT p.revision ${OWNED_CHARACTER} AND c.id = ?`).bind(actor.member_id, input.characterId).first<{ readonly revision: number | null }>();

        if (owned === null) return { kind: "done" as const, outcome: "unknown_character" as const };

        if ((owned.revision ?? 0) !== input.revision) return { kind: "done" as const, outcome: "stale" as const };
        const next = input.revision + 1;
        const { characterId, now } = input;
        const choices = parsed.choices;
        const writeToken = crypto.randomUUID();

        const entries = [
          ...choices.primary.map(profession => ({ slot: "primary", profession })),
          ...choices.secondary.map(profession => ({ slot: "secondary", profession })),
        ];

        const statements = [
          db.prepare(`
          INSERT INTO profession_plans (character_id, member_id, status, flexible, revision, updated_at, write_token)
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (
            SELECT 1 FROM characters c JOIN members m ON m.id = c.member_id
            WHERE c.id = ? AND c.member_id = ? AND c.archived_at IS NULL AND m.left_at IS NULL
          ) AND NOT EXISTS (
            SELECT 1 FROM profession_tool_calls WHERE request_id = ? AND call_id = ?
          )
          ON CONFLICT (character_id) DO UPDATE SET status = excluded.status, flexible = excluded.flexible, revision = excluded.revision, updated_at = excluded.updated_at, write_token = excluded.write_token
          WHERE profession_plans.revision = ?
        `).bind(characterId, actor.member_id, choices.status, choices.flexible ? 1 : 0, next, now, writeToken, characterId, actor.member_id, input.toolCall?.requestId ?? null, input.toolCall?.callId ?? null, input.revision),
          db.prepare("DELETE FROM profession_plan_entries WHERE character_id = ? AND (SELECT write_token FROM profession_plans WHERE character_id = ?) = ?").bind(characterId, characterId, writeToken),
          ...entries.map(entry => db.prepare(`
          INSERT INTO profession_plan_entries (character_id, slot, profession)
          SELECT ?, ?, ? WHERE (SELECT write_token FROM profession_plans WHERE character_id = ?) = ?
        `).bind(characterId, entry.slot, entry.profession, characterId, writeToken)),
          db.prepare(`
          UPDATE profession_forum SET revision = revision + 1 WHERE id = 1
            AND (SELECT write_token FROM profession_plans WHERE character_id = ?) = ?
        `).bind(characterId, writeToken),
          ...input.toolCall === undefined ? [] : [
            db.prepare(`
            INSERT INTO profession_tool_calls (request_id, call_id, requester_id, arguments, result, created_at)
            SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT write_token FROM profession_plans WHERE character_id = ?) = ?
          `).bind(input.toolCall.requestId, input.toolCall.callId, actor.member_id, input.toolCall.arguments, input.toolCall.result, now, characterId, writeToken),
            db.prepare(`
            INSERT OR REPLACE INTO planner_tool_traces (request_id, round, call_id, tool, arguments, result, created_at)
            SELECT request_id, 0, call_id, 'update_my_professions', arguments, result, created_at
            FROM profession_tool_calls WHERE request_id = ? AND call_id = ?
              AND (SELECT write_token FROM profession_plans WHERE character_id = ?) = ?
          `).bind(input.toolCall.requestId, input.toolCall.callId, characterId, writeToken),
          ],
        ];

        return { kind: "batch" as const, ownedRevision: owned.revision, statements };
      }).pipe(Effect.flatMap(step => {
        if (step.kind === "done") return Effect.succeed(step.outcome);
        const batch = db.batch;

        if (batch === undefined) return Effect.fail(storeFailure("profession.save", "D1 batch support is required for profession writes"));

        return tryD1("profession.save", () => {
          options?.onBatchDispatch?.();

          return batch.call(db, step.statements);
        }).pipe(Effect.map(results => {
          if (results[0]?.meta.changes !== 1) return "stale" as const;

          return step.ownedRevision === null ? "created" as const : "updated" as const;
        }));
      })),

      report: actor => tryD1("profession.report", async () => {
        assertActor(actor);

        if (actor.member_id.trim().length === 0) return { kind: "empty_actor" as const };
        const rows = await db.prepare(GUARDED_REPORT_SQL).bind(actor.member_id, UNDECIDED).all<typeof guardedReportRow.Encoded>();

        return { kind: "rows" as const, results: rows.results };
      }).pipe(Effect.flatMap((loaded): Effect.Effect<ProfessionReportRead, D1Failed> => {
        if (loaded.kind === "empty_actor") return Effect.fail(storeFailure("profession.report", "actor.member_id must not be empty"));

        if (loaded.results.length === 0) return Effect.succeed({ status: "denied" as const });
        const parsed = parseReportRows(loaded.results);

        if (Result.isFailure(parsed)) return Effect.fail(storeFailure("profession.report", parsed.failure));

        return Effect.succeed({ status: "ok" as const, report: parsed.success });
      })),

      readToolCallReceipt: (requestId, callId) => tryD1("profession.readToolCallReceipt", async () => {
        const saved = await db.prepare("SELECT requester_id, arguments, result FROM profession_tool_calls WHERE request_id = ? AND call_id = ?")
          .bind(requestId, callId).first();

        return saved === null ? null : decodeToolCallRow(saved);
      }),
    }));
  }
}
