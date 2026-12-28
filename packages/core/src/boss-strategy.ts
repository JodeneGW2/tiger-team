import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { strictFields } from "./schema.ts";

export const RAID_MARKERS = ["star", "circle", "diamond", "triangle", "moon", "square", "cross", "skull"] as const;

export const RESIST_SCHOOLS = ["fire", "frost", "nature", "shadow", "arcane"] as const;

interface StrategyLimits {
  readonly summary: number;
  readonly phases: number;
  readonly phaseName: number;
  readonly linesPerPhase: number;
  readonly line: number;
  readonly cooldowns: number;
  readonly when: number;
  readonly player: number;
  readonly ability: number;
  readonly note: number;
  readonly listItems: number;
  readonly listItem: number;
}

export const STRATEGY_LIMITS = {
  renderedChars: 1_500,
  editChars: 4_000,
  editRenderedChars: 3_500,
  embedChars: 4_096,
  summary: 120,
  phases: 5,
  phaseName: 40,
  linesPerPhase: 6,
  line: 90,
  cooldowns: 24,
  when: 40,
  player: 40,
  ability: 40,
  note: 60,
  listItems: 10,
  listItem: 60,
} as const satisfies StrategyLimits & { readonly renderedChars: number; readonly editChars: number; readonly editRenderedChars: number; readonly embedChars: number };

const LENIENT_LIMITS: StrategyLimits = {
  summary: 400, phases: 8, phaseName: 60, linesPerPhase: 12, line: 200, cooldowns: 40, when: 60, player: STRATEGY_LIMITS.player, ability: 60, note: 120, listItems: 20, listItem: 80,
};

const MARKER_EMOJI: Readonly<Record<typeof RAID_MARKERS[number], string>> = {
  star: "⭐", circle: "🟠", diamond: "🟣", triangle: "🟢", moon: "⚪", square: "🟦", cross: "❌", skull: "💀",
};

const minChars = (min: number) => Schema.isMinLength(min, { message: `Too small: expected string to have >=${min} characters` });

const minItems = (min: number) => Schema.isMinLength(min, { message: `Too small: expected array to have >=${min} items` });

const maxItems = (max: number, custom?: { readonly message: string }) => Schema.isMaxLength(max, custom ?? { message: `Too big: expected array to have <=${max} items` });

const minInt = (min: number) => Schema.isGreaterThanOrEqualTo(min, { message: `Too small: expected number to be >=${min}` });

const maxInt = (max: number) => Schema.isLessThanOrEqualTo(max, { message: `Too big: expected number to be <=${max}` });

const trimmedString = Schema.String.pipe(Schema.decodeTo(Schema.String, SchemaTransformation.trim()));

const text = (max: number) => Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      minChars(1),
      Schema.makeFilter((value: string) => value.length <= max || `${value.length} characters. The most is ${max}. Keep who and what, and cut the why.`).annotate({
        toJsonSchema: () => [{ maxLength: max }, true] as const,
      }),
      Schema.isPattern(/^[^\r\n\u2028\u2029]+$/u, { message: "Use one line of text." }),
    ),
    SchemaTransformation.trim(),
  ),
);

const cell = (max: number) => text(max).check(Schema.makeFilter(value => !value.includes("|"), { message: "Do not use the | sign here." }));

const OWNER_BYTES = 96;

const owner = (max: number) => cell(max).check(Schema.makeFilter(value => new TextEncoder().encode(value).length <= OWNER_BYTES, { message: `The name is more than ${OWNER_BYTES} bytes. Use a shorter name.` }));

export const ADDON_NAME_LIMITS = { summary: LENIENT_LIMITS.summary, line: LENIENT_LIMITS.line, player: 24, playerBytes: OWNER_BYTES } as const;

export const GAME_ID_MAX = 2_147_483_647;

const gameId = Schema.Int.check(minInt(1), maxInt(GAME_ID_MAX));

const versionSchema = Schema.Literal(1).annotate({ message: "Invalid input: expected 1" });

const resistSchoolSchema = Schema.Literals(RESIST_SCHOOLS).annotate({
  message: `Invalid option: expected one of ${RESIST_SCHOOLS.map(school => JSON.stringify(school)).join("|")}`,
});

const consumableIdSchema = Schema.Struct({ name: Schema.String.check(minChars(1)), item_id: gameId, aura_spell_id: Schema.optionalKey(gameId) });

const decodeConsumableId = Schema.decodeUnknownOption(consumableIdSchema, strictFields);

export type ConsumableId = typeof consumableIdSchema.Type;

const countError = (what: string, max: number, cut: string) => ({ message: `More than ${max} ${what}. ${cut}` });

function strategyFieldsOf(limit: StrategyLimits) {
  return Schema.Struct({
    v: versionSchema,
    boss: text(80),
    summary: Schema.optionalKey(text(limit.summary)),
    phases: Schema.Array(Schema.Struct({
      name: text(limit.phaseName),
      lines: Schema.Array(text(limit.line)).check(minItems(1), maxItems(limit.linesPerPhase, countError("lines in one phase", limit.linesPerPhase, "Keep the assignments and drop the rest."))),
    })).check(minItems(1), maxItems(limit.phases, countError("phases", limit.phases, "Merge phases that have the same people on the same tasks."))),
    cooldowns: Schema.Array(Schema.Struct({ when: cell(limit.when), player: owner(limit.player), ability: cell(limit.ability), note: Schema.optionalKey(cell(limit.note)) })).check(maxItems(limit.cooldowns, countError("cooldowns", limit.cooldowns, "Keep the ones that decide the fight."))),
    pull_check: Schema.Struct({
      buffs: Schema.Array(text(limit.listItem)).check(maxItems(limit.listItems)),
      consumables: Schema.Array(text(limit.listItem)).check(maxItems(limit.listItems)),
      resistances: Schema.Array(Schema.Struct({ school: resistSchoolSchema, min: Schema.Int.check(minInt(1), maxInt(500)) })).check(maxItems(RESIST_SCHOOLS.length)),
      min_durability_pct: Schema.optionalKey(Schema.Int.check(minInt(1), maxInt(100))),
      consumable_ids: Schema.optionalKey(Schema.Array(consumableIdSchema).check(maxItems(limit.listItems))),
    }),
  });
}

const unboundedStrategySchema = Schema.Struct({
  v: Schema.Literal(1),
  boss: trimmedString,
  summary: Schema.optionalKey(trimmedString),
  phases: Schema.Array(Schema.Struct({
    name: trimmedString,
    lines: Schema.Array(trimmedString),
  })),
  cooldowns: Schema.Array(Schema.Struct({
    when: trimmedString,
    player: trimmedString,
    ability: trimmedString,
    note: Schema.optionalKey(trimmedString),
  })),
  pull_check: Schema.Struct({
    buffs: Schema.Array(trimmedString),
    consumables: Schema.Array(trimmedString),
    resistances: Schema.Array(Schema.Struct({ school: resistSchoolSchema, min: Schema.Finite })),
    min_durability_pct: Schema.optionalKey(Schema.Finite),
    consumable_ids: Schema.optionalKey(Schema.Array(Schema.Struct({
      name: Schema.String,
      item_id: Schema.Finite,
      aura_spell_id: Schema.optionalKey(Schema.Finite),
    }))),
  }),
});

const decodeUnboundedStrategy = Schema.decodeUnknownOption(unboundedStrategySchema, strictFields);

const strategyFields = strategyFieldsOf(STRATEGY_LIMITS);

function idMismatchMessages(strategy: BossStrategy): readonly string[] {
  const names = new Set(strategy.pull_check.consumables);
  const seen = new Set<string>();
  const messages: string[] = [];

  for (const entry of strategy.pull_check.consumable_ids ?? []) {
    if (!names.has(entry.name) || seen.has(entry.name)) messages.push(`The game IDs of "${entry.name}" do not match one consumable name.`);
    seen.add(entry.name);
  }

  return messages;
}

const idsMatchNames = Schema.makeFilter((strategy: BossStrategy) => {
  const messages = idMismatchMessages(strategy);

  return messages.length === 0 ? true : messages.slice(0, 5).join(" ");
});

export function withConsumableIds(strategy: BossStrategy, ids: readonly ConsumableId[]): BossStrategy {
  const { consumable_ids: _earlier, ...check } = strategy.pull_check;
  const names = new Set(check.consumables);
  const kept = new Map<string, ConsumableId>();

  for (const entry of ids) {
    const valid = decodeConsumableId(entry);

    if (Option.isSome(valid) && names.has(valid.value.name) && !kept.has(valid.value.name)) kept.set(valid.value.name, valid.value);
  }

  return { ...strategy, pull_check: kept.size === 0 ? check : { ...check, consumable_ids: [...kept.values()] } };
}

export type BossStrategy = typeof strategyFields.Type;

export type StrategyBody = Omit<BossStrategy, "v" | "boss">;

const { v: _v, boss: _boss, pull_check: pullCheckField, ...bodyFields } = strategyFields.fields;

const { consumable_ids: _consumableIds, ...bodyPullCheckFields } = pullCheckField.fields;

export const strategyBodySchema = Schema.Struct({
  ...bodyFields,
  pull_check: Schema.Struct(bodyPullCheckFields),
});

function withMarkerSymbols(line: string): string {
  return line.replace(/\{([a-z]+)\}/gu, (whole, name: string) => {
    const symbol = Object.entries(MARKER_EMOJI).find(([marker]) => marker === name)?.[1];

    return symbol ?? whole;
  });
}

const capitalized = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

const cooldownNote = (cooldown: BossStrategy["cooldowns"][number]): string => (cooldown.note === undefined ? "" : ` (${withMarkerSymbols(cooldown.note)})`);

function roleInstruction(heading: string, line: string): string {
  const label = /^(tanks|healers|melee|ranged|dps|raid|everyone|all)\s*:\s*(?=\S)/iu.exec(line);

  return label?.[1]?.toLowerCase() === heading.toLowerCase() ? line.slice(label[0].length) : line;
}

function renderLines(strategy: BossStrategy, grouped: boolean, editor = false): string {
  const lines = [`**${strategy.boss}**`];

  if (strategy.summary !== undefined) lines.push(`*${withMarkerSymbols(strategy.summary)}*`);

  for (const phase of strategy.phases) {
    lines.push("", `**${phase.name}**`);

    for (const line of phase.lines) lines.push(`- ${withMarkerSymbols(editor ? line : roleInstruction(phase.name, line))}`);
  }

  if (strategy.cooldowns.length > 0) {
    if (!grouped) lines.push("", "**Cooldowns**", ...strategy.cooldowns.map(cooldown => `- ${cooldown.when}: ${cooldown.player}, ${cooldown.ability}${cooldownNote(cooldown)}`));
    else {
      const groups = new Map<string, BossStrategy["cooldowns"]>();

      for (const cooldown of strategy.cooldowns) groups.set(cooldown.when, [...groups.get(cooldown.when) ?? [], cooldown]);

      for (const [when, rows] of groups) lines.push("", `**Cooldowns · ${when}**`, ...rows.map(cooldown => `- ${cooldown.player}: ${cooldown.ability}${cooldownNote(cooldown)}`));
    }
  }

  return lines.join("\n");
}

export function renderBossStrategy(strategy: BossStrategy): string {
  const grouped = renderLines(strategy, true);

  return grouped.length <= STRATEGY_LIMITS.embedChars ? grouped : renderLines(strategy, false);
}

export function strategyLength(strategy: BossStrategy): number {
  const lines = [renderLines(strategy, false, true)];
  const check = strategy.pull_check;
  const checkLines: string[] = [];

  if (check.buffs.length > 0) checkLines.push(`Buffs: ${check.buffs.join(", ")}`);

  if (check.consumables.length > 0) checkLines.push(`Consumables: ${check.consumables.join(", ")}`);

  if (check.resistances.length > 0) checkLines.push(`Resistances: ${check.resistances.map(item => `${capitalized(item.school)} ${item.min}`).join(", ")}`);

  if (check.min_durability_pct !== undefined) checkLines.push(`Durability: ${check.min_durability_pct}% or better`);

  if (checkLines.length > 0) lines.push("", "**Pull check**", ...checkLines.map(line => `- ${line}`));

  return lines.join("\n").length;
}

export function strategyToEditText(strategy: BossStrategy): string {
  const lines: string[] = [];

  if (strategy.summary !== undefined) lines.push(`SUMMARY: ${strategy.summary}`);

  for (const phase of strategy.phases) lines.push(`## ${phase.name}`, ...phase.lines.map(line => `- ${line}`));

  for (const cooldown of strategy.cooldowns) lines.push(`CD: ${[cooldown.when, cooldown.player, cooldown.ability, ...cooldown.note === undefined ? [] : [cooldown.note]].join(" | ")}`);

  const check = strategy.pull_check;

  lines.push(...check.buffs.map(buff => `BUFF: ${buff}`), ...check.consumables.map(item => `CONSUMABLE: ${item}`), ...check.resistances.map(item => `RESIST: ${item.school} ${item.min}`));

  if (check.min_durability_pct !== undefined) lines.push(`DURABILITY: ${check.min_durability_pct}`);

  return lines.join("\n");
}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const EXPECTED_TYPE_NAMES = new Map<string, string>([
  ["String", "string"],
  ["Number", "number"],
  ["Boolean", "boolean"],
  ["Arrays", "array"],
  ["Objects", "object"],
  ["Null", "null"],
  ["Undefined", "undefined"],
]);

function expectedTypeName(ast: SchemaAST.AST | undefined): string {
  if (ast === undefined) return "valid value";

  if (SchemaAST.isLiteral(ast)) return JSON.stringify(ast.literal);

  if (ast.encoding !== undefined && ast.encoding.length > 0) return expectedTypeName(ast.encoding[0]?.to ?? ast);

  return EXPECTED_TYPE_NAMES.get(ast._tag) ?? "valid value";
}

function receivedTypeName(value: StrategyJson | undefined): string {
  if (value === undefined) return "undefined";

  if (value === null) return "null";

  if (Array.isArray(value)) return "array";

  if (Predicate.isString(value)) return "string";

  if (Predicate.isNumber(value)) return "number";

  if (Predicate.isBoolean(value)) return "boolean";

  if (Predicate.isObject(value)) return "object";

  return "unknown";
}

function formatPath(path: readonly PropertyKey[], message: string): string {
  const where = path.map(part => (/^\d+$/u.test(String(part)) ? `#${Number(part) + 1}` : String(part))).join(" ");

  return where === "" ? message : `${where}: ${message}`;
}

function isJsonArray(value: StrategyJson): value is readonly StrategyJson[] {
  return Array.isArray(value);
}

function stepJson(value: StrategyJson | undefined, key: PropertyKey): StrategyJson | undefined {
  if (value === undefined || value === null || Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value)) return undefined;

  if (isJsonArray(value)) return Predicate.isNumber(key) ? value[key] : undefined;

  if (!Predicate.isString(key) || !Object.hasOwn(value, key)) return undefined;

  return value[key];
}

function firstFormattedMessage(issue: SchemaIssue.Issue): string {
  return formatIssues(issue).issues[0]?.message ?? "Invalid input";
}

function hasCustomMessage(ast: SchemaAST.AST): boolean {
  return ast.annotations?.["message"] !== undefined;
}

function isObjectUnexpectedKey(issue: SchemaIssue.Issue): string | null {
  if (!Predicate.isTagged(issue, "Pointer") || !Predicate.isTagged(issue.issue, "UnexpectedKey") || issue.path.length !== 1) return null;
  const key = issue.path[0];

  return key === undefined ? null : String(key);
}

function collectIssueLines(
  issue: SchemaIssue.Issue,
  path: readonly PropertyKey[],
  current: StrategyJson | undefined,
  out: string[],
  parentAst: SchemaAST.AST | undefined,
  skipRootFilters: boolean,
): void {
  Match.value(issue).pipe(
    Match.tag("Pointer", pointer => {
      let next = current;

      for (const part of pointer.path) next = stepJson(next, part);

      collectIssueLines(pointer.issue, [...path, ...pointer.path], next, out, parentAst, false);
    }),
    Match.tag("Composite", composite => {
      if (SchemaAST.isObjects(composite.ast)) {
        const unexpected: string[] = [];

        for (const child of composite.issues) {
          if (skipRootFilters && Predicate.isTagged(child, "Filter")) continue;
          const extra = isObjectUnexpectedKey(child);

          if (extra !== null) unexpected.push(extra);
          else collectIssueLines(child, path, current, out, composite.ast, false);
        }

        if (unexpected.length === 1) out.push(formatPath(path, `Unrecognized key: ${JSON.stringify(unexpected[0])}`));
        else if (unexpected.length > 1) out.push(formatPath(path, `Unrecognized keys: ${unexpected.map(key => JSON.stringify(key)).join(", ")}`));

        return;
      }

      for (const child of composite.issues) collectIssueLines(child, path, current, out, composite.ast, false);

      if (SchemaAST.isArrays(composite.ast) && Array.isArray(current) && composite.ast.checks !== undefined && !composite.issues.some(child => Predicate.isTagged(child, "Filter"))) {
        for (const check of composite.ast.checks) {
          if (!Predicate.isTagged(check, "Filter")) continue;
          const result = check.run(current, composite.ast, strategyDecodeOptions);

          if (result !== undefined) {
            const message = check.annotations?.["message"];
            out.push(formatPath(path, Predicate.isString(message) ? message : firstFormattedMessage(result)));
          }
        }
      }
    }),
    Match.tag("MissingKey", () => {
      const last = path.at(-1);
      const property = parentAst !== undefined && SchemaAST.isObjects(parentAst) ? parentAst.propertySignatures.find(sig => sig.name === last) : undefined;
      out.push(formatPath(path, `Invalid input: expected ${expectedTypeName(property?.type)}, received undefined`));
    }),
    Match.tag("InvalidType", invalid => {
      const message = hasCustomMessage(invalid.ast)
        ? firstFormattedMessage(invalid)
        : `Invalid input: expected ${expectedTypeName(invalid.ast)}, received ${receivedTypeName(current)}`;

      out.push(formatPath(path, message));
    }),
    Match.tag("Encoding", encoding => collectIssueLines(encoding.issue, path, current, out, encoding.ast, false)),
    Match.tag("Filter", filter => {
      const message = firstFormattedMessage(filter);
      out.push(formatPath(path, message === "Expected an integer" ? "Invalid input: expected int, received number" : message));
    }),
    Match.orElse(other => {
      for (const formatted of formatIssues(other).issues) out.push(formatPath(path, formatted.message));
    }),
  );
}

const ADDON_HEADER = " · Wednesday".length;

function sizeMessages(strategy: BossStrategy, max: number, extra: number, advice: (over: number) => string, countShown: boolean): readonly string[] {
  const flat = countShown ? renderLines(strategy, false).length : strategyLength(strategy) + extra;
  const shown = countShown ? renderBossStrategy(strategy).length : 0;
  const edit = strategyToEditText(strategy).length;
  const messages: string[] = [];

  if (flat > max) messages.push(`The text is ${flat} characters. The most is ${max}. ${advice(flat - max)}`);
  else if (shown > max) messages.push(`Discord shows the text as ${shown} characters, because a header stands above the cooldowns of each moment. The most is ${max}. ${advice(shown - max)}`);

  if (edit > STRATEGY_LIMITS.editChars) messages.push(`The edit text is ${edit} characters. The most is ${STRATEGY_LIMITS.editChars}. A raid marker such as {skull} takes more room there. Cut ${edit - STRATEGY_LIMITS.editChars} or more.`);

  return messages;
}

function sizeCheck(max: number, extra: number, advice: (over: number) => string, countShown: boolean) {
  return Schema.makeFilter((strategy: BossStrategy) => {
    const messages = sizeMessages(strategy, max, extra, advice, countShown);

    return messages.length === 0 ? true : messages.join(" ");
  });
}

const strictSizeAdvice = (over: number) => `Cut ${over} or more: drop lines that say why, lines that repeat the pull check, and any line that is not a name and a task.`;

const editSizeAdvice = () => "Shorten it.";

export const bossStrategySchema = strategyFields.check(
  sizeCheck(STRATEGY_LIMITS.renderedChars, 0, strictSizeAdvice, true),
  idsMatchNames,
);

const editedSchema = strategyFieldsOf(LENIENT_LIMITS).check(sizeCheck(STRATEGY_LIMITS.editRenderedChars, ADDON_HEADER, editSizeAdvice, false));

const storedSchema = strategyFieldsOf(LENIENT_LIMITS).check(idsMatchNames);

const strategyDecodeOptions = { errors: "all", onExcessProperty: "error" } as const;

const decodeJsonRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

const decodeBossStrategy = Schema.decodeUnknownResult(bossStrategySchema, strategyDecodeOptions);

const decodeEditedStrategy = Schema.decodeUnknownResult(editedSchema, strategyDecodeOptions);

const decodeStoredStrategy = Schema.decodeUnknownResult(storedSchema, strategyDecodeOptions);

export function parseStoredStrategy(raw: StrategyJson): StrategyParse {
  const found = decodeJsonRecord(raw);

  if (Option.isNone(found)) return { ok: false, error: "The stored strategy is not an object." };
  const { night: _night, ...strategy } = found.value;

  return checkStrategy(strategy, decodeStoredStrategy(strategy), idMismatchMessages);
}

export type StrategyJson = Schema.Json;

export type StrategyParse = { readonly ok: true; readonly strategy: BossStrategy } | { readonly ok: false; readonly error: string };

function checkStrategy(
  raw: StrategyJson,
  parsed: Result.Result<BossStrategy, Schema.SchemaError>,
  extraChecks: (strategy: BossStrategy) => readonly string[],
): StrategyParse {
  if (Result.isSuccess(parsed)) return { ok: true, strategy: parsed.success };
  const lines: string[] = [];

  collectIssueLines(parsed.failure.issue, [], raw, lines, undefined, true);
  const base = decodeUnboundedStrategy(raw);

  if (Option.isSome(base)) lines.push(...extraChecks(base.value));

  return { ok: false, error: lines.slice(0, 5).join(" ") };
}

export function makeBossStrategy(boss: string, body: Readonly<Record<string, StrategyJson>>): StrategyParse {
  const input: StrategyJson = { v: 1, boss, ...body };

  const parsed = checkStrategy(input, decodeBossStrategy(input), strategy => [
    ...sizeMessages(strategy, STRATEGY_LIMITS.renderedChars, 0, strictSizeAdvice, true),
    ...idMismatchMessages(strategy),
  ]);

  if (!parsed.ok) return parsed;

  return {
    ok: true,
    strategy: {
      ...parsed.strategy,
      phases: parsed.strategy.phases.map(phase => ({ ...phase, lines: phase.lines.map(line => roleInstruction(phase.name, line)) })),
    },
  };
}

type EditCooldown = { when: string; player: string; ability: string; note?: string };

type EditCandidate = {
  v: 1;
  boss: string;
  summary?: string;
  phases: { name: string; lines: string[] }[];
  cooldowns: EditCooldown[];
  pull_check: { buffs: string[]; consumables: string[]; resistances: { school: string; min: number }[]; min_durability_pct?: number };
};

export function parseStrategyEditText(input: string, boss: string, known: readonly ConsumableId[] = []): StrategyParse {
  const candidate: EditCandidate = {
    v: 1, boss, phases: [], cooldowns: [], pull_check: { buffs: [], consumables: [], resistances: [] },
  };

  for (const [index, raw] of input.split(/\r?\n/u).entries()) {
    const line = raw.trim();
    const fail = (reason: string): StrategyParse => ({ ok: false, error: `Line ${index + 1}: ${reason}` });

    if (line === "") continue;
    const phase = candidate.phases.at(-1);

    if (line.startsWith("## ")) candidate.phases.push({ name: line.slice(3), lines: [] });
    else if (line.startsWith("- ")) {
      if (phase === undefined) return fail("put a ## phase name above the first - line.");
      phase.lines.push(line.slice(2));
    } else if (line.startsWith("SUMMARY:")) {
      if (candidate.summary !== undefined) return fail("use SUMMARY: only once.");
      candidate.summary = line.slice("SUMMARY:".length);
    } else if (line.startsWith("CD:")) {
      const parts = line.slice(3).split("|").map(part => part.trim());
      const [when, player, ability, note, ...extra] = parts;

      if (parts.length < 3 || extra.length > 0 || when === undefined || player === undefined || ability === undefined) return fail("write CD: when | player | ability | note (the note is optional).");
      const cooldown: EditCooldown = { when, player, ability };

      if (note !== undefined && note !== "") cooldown.note = note;
      candidate.cooldowns.push(cooldown);
    } else if (line.startsWith("BUFF:")) candidate.pull_check.buffs.push(line.slice("BUFF:".length));
    else if (line.startsWith("CONSUMABLE:")) candidate.pull_check.consumables.push(line.slice("CONSUMABLE:".length));
    else if (line.startsWith("RESIST:")) {
      const match = /^\s*([a-z]+)\s+(\d{1,3})\s*$/u.exec(line.slice("RESIST:".length));

      if (match === null) return fail("write RESIST: fire 120.");
      candidate.pull_check.resistances.push({ school: match[1] ?? "", min: Number(match[2]) });
    } else if (line.startsWith("DURABILITY:")) {
      const value = /^\s*(\d{1,3})\s*$/u.exec(line.slice("DURABILITY:".length));

      if (value === null) return fail("write DURABILITY: 80.");
      candidate.pull_check.min_durability_pct = Number(value[1]);
    } else return fail("start a line with ##, -, SUMMARY:, CD:, BUFF:, CONSUMABLE:, RESIST: or DURABILITY:.");
  }

  const parsed = checkStrategy(candidate, decodeEditedStrategy(candidate), strategy => sizeMessages(strategy, STRATEGY_LIMITS.editRenderedChars, ADDON_HEADER, editSizeAdvice, false));

  return parsed.ok && known.length > 0 ? { ok: true, strategy: withConsumableIds(parsed.strategy, known) } : parsed;
}

export function bossKey(name: string): string {
  return name.replace(/[\u2018\u2019]/gu, "'").trim().replace(/\s+/gu, " ").toLowerCase();
}
