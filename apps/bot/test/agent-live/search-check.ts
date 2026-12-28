import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { CorpusCase } from "../../corpus/schema.ts";

type SearchCheck = Extract<CorpusCase["expect"]["state"][number], { kind: "outbound_query_includes" | "outbound_queries_exclude" }>;

function hasNumber(query: string, digits: string): boolean {
  return new RegExp(`(?<![\\w.$])${digits}(?![\\w%])(?!\\s*(?:-|–|—|to\\b|through\\b|thru\\b)\\s*\\d)`, "u").test(query);
}

function mentions(query: string, term: string): boolean {
  return term.split("|").some(option => /^\d+$/u.test(option) ? hasNumber(query, option) : query.includes(option));
}

export function matchesSearch(check: SearchCheck, searches: readonly { readonly query: string }[]): boolean {
  const terms = check.text.map(term => term.toLowerCase());
  const queries = searches.map(entry => entry.query.toLowerCase());

  return check.kind === "outbound_query_includes"
    ? queries.some(query => terms.every(term => mentions(query, term)))
    : queries.every(query => terms.every(term => !query.includes(term)));
}

export const MODEL_CHOICES = { sonnet: "claude-sonnet-5-6", opus: "claude-opus-5-6" } as const;

export type ModelChoice = "auto" | keyof typeof MODEL_CHOICES;

const NAMES = ["sonnet", "opus"] as const satisfies readonly (keyof typeof MODEL_CHOICES)[];

export interface ModelSelection {
  readonly choice: ModelChoice;
  readonly modelId: string;
}

export function selectModel(name: string | undefined): ModelSelection {
  const text = (name ?? "auto").trim().toLowerCase();

  if (text === "auto") return { choice: "auto", modelId: MODEL_CHOICES.sonnet };
  const choice = NAMES.find(key => key === text || MODEL_CHOICES[key] === text);

  if (choice === undefined) throw new Error(`Unknown model "${text}". Use auto, ${NAMES.join(", ")}.`);

  return { choice, modelId: MODEL_CHOICES[choice] };
}

export function selectModels(list: string | undefined): readonly ModelSelection[] {
  const names = (list ?? "auto").split(",").map(name => name.trim()).filter(Boolean);

  return [...new Set(names.map(name => selectModel(name).choice))].map(choice => selectModel(choice));
}

export function liveAiModels(hints: ReadonlySet<string>, judge: string, choice: ModelChoice): ReadonlySet<string> {
  return choice === "auto" ? new Set([...hints, judge]) : hints;
}

export function requestModel(body: string): string | null {
  try {
    const parsed = Schema.decodeUnknownOption(looseStruct({ model: Schema.String }))(JSON.parse(body));

    return Option.isSome(parsed) ? parsed.value.model : null;
  } catch {
    return null;
  }
}

export function modelFault(choice: ModelChoice, modelId: string, served: readonly string[]): string | null {
  if (choice === "auto") return null;

  if (served.length === 0) return `no call named ${modelId}`;
  const other = served.filter(model => model !== modelId);

  return other.length === 0 ? null : `calls named ${[...new Set(other)].join(", ")} instead of ${modelId}`;
}
