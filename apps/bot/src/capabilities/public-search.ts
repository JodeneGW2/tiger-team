import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { defineAgentContract, toolDefinition } from "./agent.ts";
import { chatTool } from "./chat-tool.ts";
import { implement, type Operation } from "./contract.ts";
import { openParameters } from "./effect-parameters.ts";
import { callIdOrNew } from "./tool-call.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { WCL_SEARCH_REFUSAL, isWarcraftLogsHit, isWarcraftLogsQuery } from "./warcraftlogs-policy.ts";

export const WEB_SCOPES = ["forever", "wowhead", "general"] as const;

export type WebScope = (typeof WEB_SCOPES)[number];

const DEFAULT_SCOPE = "forever" as const;

const READ = { readOnly: true } as const;

export const WEB_SOURCE_HANDLE = /^web([1-9]\d*)-(10|[1-9])$/u;

export const PUBLIC_SEARCH_TIMEOUT_MS = 15_000;

const Source = Schema.Struct({ title: Schema.String, url: Schema.String, description: Schema.String });

type WebSource = typeof Source.Type;

const Found = Schema.Struct({ ...Source.fields, handle: Schema.String });

const PublicOutput = Schema.Struct({ items: Schema.Array(Found) });

const PublicFailure = Schema.Struct({ items: Schema.Array(Found), error: Schema.String });

export interface WebResult {
  readonly items: readonly WebSource[];
  readonly error?: string | undefined;
}

const Scope = Schema.Literals(WEB_SCOPES).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(DEFAULT_SCOPE)),
  Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_SCOPE)),
);

const scopeField = Schema.optionalKey(Schema.String.annotate({ description: `One of ${WEB_SCOPES.join(", ")}.` }));

const PublicParameters = Schema.Struct({
  scope: scopeField,
  query: Schema.String.annotate({ description: "The public search words." }),
});

const PublicInput = Schema.Struct({
  scope: Scope,
  query: Schema.optional(Schema.String),
});

export interface PublicSearchRequest {
  readonly query: string;
  readonly scope: WebScope;
  readonly slot: number;
  readonly timeoutMs: number;
}

export class PublicWebSearch extends Context.Service<PublicWebSearch, {
  readonly leaks: (query: string) => readonly string[];
  readonly slot: (callId: string) => Operation<number>;
  readonly search: (request: PublicSearchRequest) => Operation<WebResult>;
  readonly fallback: string;
  readonly callId: string;
}>()("tiger/capabilities/PublicWebSearch") {}

const publicSearchContract = defineAgentContract({
  name: "web_search",
  description: "Search public pages for game lore, quests, guides, mechanics, and current facts. Use 2 to 12 public search words. Leave out member names, personal details, roster, and channel text. Do not use for Warcraft Logs reports, searches, rankings, parses, comparisons, or combat data; use the official Warcraft Logs API tools instead. Results contain extracts. Use a result handle with read_source to read its page. Cite only pages that support the answer.",
  parameters: openParameters(PublicParameters),
  chat: { arguments: "required", json: "plain", invalid: { items: [], error: "Give a scope and a query of public words." } },
  input: PublicInput,
  output: PublicOutput,
  failure: PublicFailure,
  annotations: READ,
});

export const publicSearchAction = implement(publicSearchContract, ({ scope, query: rawQuery }) => Effect.gen(function*() {
  const service = yield* PublicWebSearch;
  const query = rawQuery?.trim() || service.fallback;

  if (isWarcraftLogsQuery(query, service.fallback)) return yield* Effect.fail({ items: [], error: WCL_SEARCH_REFUSAL });
  const leaked = service.leaks(query);

  if (leaked.length > 0) return yield* Effect.fail({ items: [], error: `The query holds words from private guild data (${leaked.slice(0, 3).join(", ")}). Search with public game terms only.` });
  const slot = yield* service.slot(service.callId);
  const result = yield* service.search({ query, scope, slot, timeoutMs: PUBLIC_SEARCH_TIMEOUT_MS });
  const items = result.items.flatMap((item, index) => isWarcraftLogsHit(item) ? [] : [{ ...item, handle: `web${slot}-${index + 1}` }]);

  return result.error === undefined ? { items } : yield* Effect.fail({ items, error: result.error });
}));

export function publicSearchTool(services: (callId: string) => Context.Context<PublicWebSearch>) {
  return chatTool(publicSearchAction, call => services(callIdOrNew(call?.id)));
}

export const recordedGuideSearch: ReadOnlyTextTool = {
  definition: toolDefinition(publicSearchContract),
  run: () => Effect.fail(new Error("Only the recorded guide is available.")),
};
