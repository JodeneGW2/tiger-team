import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Chat } from "./chat-tool.ts";
import { defineContract, implement, inWireOrder, strictFields, type Operations, type Operation, type Stop } from "./contract.ts";
import { strictParameters } from "./effect-parameters.ts";
import { LogFailure, UNTRUSTED } from "./log-results.ts";
import { WARCRAFT_LOGS_MEMBER_ACCESS } from "./warcraftlogs-access.ts";

export type Json = Schema.Json;

export const WCL_QUERY_CALLS = 150;

export const LIVE_QUERY_CALLS = 40;

export type WclQueryLimit = typeof WCL_QUERY_CALLS | typeof LIVE_QUERY_CALLS;

export const WCL_QUERY_BYTES = 24_000;

const RESULT_BYTES = WCL_QUERY_BYTES - 384;

const MAX_QUERY_CHARS = 8_000;

const INVALID_QUERY = "Give the query text as `query`, and `variables` as an object when the query has them. Nothing was read.";

const QUOTA = "rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }";

const isJsonValue = Schema.is(Schema.Json);

const decodeString = Schema.decodeUnknownSync(Schema.String);

function isJsonRecord(value: Json | undefined): value is Readonly<Record<string, Json>> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

type Variables = Readonly<Record<string, Json>>;

function toMutableVariables(value: Schema.JsonObject): Variables {
  return Object.fromEntries(Object.entries(value).flatMap<[string, Json]>(([key, item]) => key === "__proto__" ? [] : [[key, toMutableJson(item)]]));
}

const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value) && !Array.isArray(value);

function toMutableJson(value: Schema.Json): Json {
  if (value === null || Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value)) return value;

  return isJsonObject(value) ? toMutableVariables(value) : value.map(toMutableJson);
}

const QueryText = Schema.String.check(Schema.isMinCodePoints(2), Schema.isMaxCodePoints(MAX_QUERY_CHARS));

const MutableVariables = Schema.declare(
  (value): value is Variables => isJsonValue(value) && isJsonObject(value),
);

const VariablesSchema = Schema.Json.pipe(
  Schema.refine(isJsonObject),
  Schema.decodeTo(MutableVariables, SchemaTransformation.transform<Variables, Schema.JsonObject>({ decode: toMutableVariables, encode: value => value })),
);

const QueryInput = Schema.Struct({
  query: QueryText,
  variables: Schema.optional(VariablesSchema),
});

const QueryParametersInput = Schema.Struct({
  query: QueryText,
});

const JSON_REF = { $ref: "#/$defs/__schema0" } as const;

const JSON_RECORD_SCHEMA = {
  type: "object",
  propertyNames: { type: "string" },
  additionalProperties: JSON_REF,
} as const;

function buildQueryParameters(): JsonSchema.JsonSchema {
  const base = strictParameters(QueryParametersInput);
  const properties = Predicate.isObject(base.properties) ? { ...base.properties, variables: JSON_RECORD_SCHEMA } : { variables: JSON_RECORD_SCHEMA };

  return {
    ...base,
    properties,
    $defs: {
      __schema0: {
        anyOf: [
          { type: "string" },
          { type: "number" },
          { type: "boolean" },
          { type: "null" },
          { type: "array", items: JSON_REF },
          JSON_RECORD_SCHEMA,
        ],
      },
    },
  };
}

const QUERY_PARAMETERS = buildQueryParameters();

export type QueryCheck = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string };

const refusal = (message: string): QueryCheck => ({ ok: false, message });

const NOT_READ_ONLY = "Only one read query is allowed. Give one `query` operation (fragments are fine). A mutation, a subscription and a second operation are refused.";

function afterString(text: string, index: number): number {
  if (text.startsWith("\"\"\"", index)) {
    let end = text.indexOf("\"\"\"", index + 3);

    while (end > 0 && text.charAt(end - 1) === "\\") end = text.indexOf("\"\"\"", end + 3);

    return end === -1 ? -1 : end + 3;
  }

  let end = index + 1;

  while (end < text.length && text.charAt(end) !== "\"" && text.charAt(end) !== "\n" && text.charAt(end) !== "\r") end += text.charAt(end) === "\\" ? 2 : 1;

  return text.charAt(end) === "\"" ? end + 1 : -1;
}

export function readOnlyQuery(text: string): QueryCheck {
  const definitions: { readonly keyword: string; open: number }[] = [];
  let current: (typeof definitions)[number] | null = null;
  let depth = 0;
  let parens = 0;

  for (let index = 0; index < text.length;) {
    const char = text.charAt(index);

    if (char === "#") {
      const end = text.slice(index).search(/[\n\r]/);
      index = end === -1 ? text.length : index + end + 1;
      continue;
    }

    if (char === "\"") {
      index = afterString(text, index);

      if (index === -1) return refusal("The query has a string that does not end.");
      continue;
    }

    if (char === "(") parens += 1;
    else if (char === ")") parens -= 1;
    else if (parens === 0 && char === "{") {
      if (depth === 0 && current === null) definitions.push(current = { keyword: "query", open: index });
      else if (depth === 0 && current !== null && current.open === -1) current.open = index;
      depth += 1;
    } else if (parens === 0 && char === "}") {
      depth -= 1;

      if (depth === 0) current = null;
    } else if (depth === 0 && parens === 0 && current === null && /[A-Za-z_]/u.test(char)) {
      const word = /^[A-Za-z0-9_]+/u.exec(text.slice(index))?.[0] ?? char;
      definitions.push(current = { keyword: word, open: -1 });
      index += word.length;
      continue;
    }

    if (depth < 0 || parens < 0) return refusal("The query has a bracket without a pair.");
    index += 1;
  }

  if (depth !== 0 || parens !== 0 || current !== null) return refusal("The query has a bracket without a pair.");
  const operations = definitions.filter(definition => definition.keyword !== "fragment");
  const operation = operations[0];

  if (operation === undefined || operations.length !== 1 || operation.keyword !== "query") return refusal(NOT_READ_ONLY);

  return { ok: true, text: `${text.slice(0, operation.open + 1)} ${QUOTA} ${text.slice(operation.open + 1)}` };
}

export type ReportAccess =
  | ({ readonly ok: true } & ReportVisibility)
  | { readonly ok: false; readonly message: string };

export type ReportGuard = (codes: readonly string[]) => Operation<ReportAccess>;

const bytes = (text: string): number => new TextEncoder().encode(text).length;

function shorten(value: Json, limit: number, path: string, cuts: Cut[]): Json {
  if (Array.isArray(value)) {
    if (value.length > limit) cuts.push({ path, kept: limit, of: value.length });

    return value.slice(0, limit).map((item, index) => shorten(item, limit, `${path}[${index}]`, cuts));
  }

  if (value instanceof Object) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item, limit, path === "" ? key : `${path}.${key}`, cuts)]));

  return value;
}

function rowTotal(value: Json): number {
  if (!isJsonRecord(value)) return 0;
  const total = value["total"];

  return Predicate.isNumber(total) && Number.isFinite(total) ? total : 0;
}

function compactEntry(value: Json, limit: number): Json {
  if (!isJsonRecord(value)) return value;

  return Object.fromEntries(Object.entries(value).flatMap<[string, Json]>(([key, item]) => {
    if (key === "gear" || key === "talents") return [];

    if (Array.isArray(item)) {
      const items = item.toSorted((a, b) => rowTotal(b) - rowTotal(a)).slice(0, limit).map(row => compactEntry(row, limit));

      return [[key, items]];
    }

    return isJsonRecord(item) && JSON.stringify(item).length > 256 ? [] : [[key, item]];
  }));
}

function compactTables(value: Json, limit: number): Json {
  if (!isJsonRecord(value)) return value;
  const body = value["data"];

  if (isJsonRecord(body)) {
    const lists = ["entries", "auras"].flatMap<[string, Json]>(key => {
      const rows = body[key];

      return Array.isArray(rows) ? [[key, rows.map(row => compactEntry(row, limit))], [`${key}Compacted`, true]] : [];
    });

    if (lists.length > 0) {
      return { ...value, data: { ...body, ...Object.fromEntries(lists), compaction: `Gear, talents and large records are omitted. Each nested list keeps up to ${limit} rows.` } };
    }
  }

  const updates = Object.entries(value).flatMap(([key, item]) => {
    const compacted = compactTables(item, limit);

    return compacted === item ? [] : [[key, compacted]];
  });

  return updates.length === 0 ? value : { ...value, ...Object.fromEntries(updates) };
}

export interface Redaction {
  readonly hide: (value: Json, names: ReadonlyMap<string, string>) => Json;
  readonly hasUnknown: (value: Json, names: ReadonlyMap<string, string>) => boolean;
}

export type Hiding = { readonly names: ReadonlyMap<string, string>; readonly check: boolean };

type Cut = { path: string; kept: number; of: number };

export type QueryReply = Readonly<Record<string, Json>>;

export interface SavedQueryReply {
  readonly reply: QueryReply;
  readonly text: string;
}

type FreshSavedReply = typeof FreshReply.Type | typeof TruncatedReply.Type | typeof NoteOnlyTruncatedReply.Type;

interface CappedReply extends SavedQueryReply {
  readonly reply: FreshSavedReply;
}

function fitReply(reply: FreshSavedReply): CappedReply | null {
  const text = JSON.stringify(reply);

  return bytes(text) <= RESULT_BYTES ? { reply, text } : null;
}

export function capReply(data: Json, errors: string[], redaction: Redaction, hiding: Hiding): CappedReply | null {
  if (hiding.check && redaction.hasUnknown(data, hiding.names)) return null;
  const plain = JSON.stringify({ data, errors, untrusted: UNTRUSTED });

  if (bytes(plain) <= RESULT_BYTES) {
    const full = fitReply({ data: redaction.hide(data, hiding.names), errors, untrusted: UNTRUSTED });

    if (full !== null) return full;
  }

  let compact = data;

  for (const limit of [5, 3, 2]) {
    compact = compactTables(data, limit);

    if (compact === data) break;

    if (bytes(JSON.stringify(compact)) > 2 * RESULT_BYTES) continue;
    const trimmed = fitReply({ data: redaction.hide(compact, hiding.names), errors, untrusted: UNTRUSTED });

    if (trimmed !== null) return trimmed;
  }

  const how = "The result was cut. Ask for less: fewer fight IDs, a shorter startTime to endTime window, a smaller limit, a filterExpression, or the next page with startTime = nextPageTimestamp.";

  for (let limit = 200; limit >= 1; limit = Math.floor(limit / 2)) {
    const cuts: Cut[] = [];
    const part = shorten(compact, limit, "", cuts);

    if (bytes(JSON.stringify(part)) > 2 * WCL_QUERY_BYTES) continue;
    const cut = fitReply({ truncated: true, note: how, cuts: redaction.hide(cuts, hiding.names), data: redaction.hide(part, hiding.names), errors, untrusted: UNTRUSTED });

    if (cut !== null) return cut;
  }

  const reply: FreshSavedReply = { truncated: true, note: `${how} The result has no list that can be cut: ${bytes(plain)} bytes in all.`, errors, untrusted: UNTRUSTED };

  return { reply, text: JSON.stringify(reply) };
}

function withoutQuota(data: Json): Json {
  return isJsonRecord(data) ? Object.fromEntries(Object.entries(data).filter(([key]) => key !== "rateLimitData")) : data;
}

const description = (maxQueries: number) => [
  "Run one read-only GraphQL query on the Warcraft Logs v2 API and get the JSON back. Use it for what the other raid log tools do not give:",
  "enemy and add data, first deaths with times, interrupts, dispels, buffs, casts, any list of events.",
  "Give the whole query text and its variables. One `query` only. Start with one whole-fight table. Large tables keep totals and the top details.",
  `A run can make up to ${maxQueries} distinct queries. An identical query returns its saved result. If the result is cut at about 24 KB, narrow it with fightIDs, startTime and endTime, limit or filterExpression.`,
  "Use small batches and keep the findings you need for the answer. Read the skill for the report fields.",
].join(" ");

function sortedJson(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortedJson);

  return isJsonRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson(value[key] ?? null)])) : value;
}

const FreshReply = Schema.Struct({
  data: Schema.Json,
  errors: Schema.Array(Schema.String),
  untrusted: Schema.String,
});

const TruncatedReply = Schema.Struct({
  truncated: Schema.Literal(true),
  note: Schema.String,
  cuts: Schema.Json,
  data: Schema.Json,
  errors: Schema.Array(Schema.String),
  untrusted: Schema.String,
});

const NoteOnlyTruncatedReply = Schema.Struct({
  truncated: Schema.Literal(true),
  note: Schema.String,
  errors: Schema.Array(Schema.String),
  untrusted: Schema.String,
});

const PendingReply = Schema.Struct({
  note: Schema.String,
});

const RepeatReply = Schema.Record(Schema.String, Schema.Json).pipe(
  Schema.refine((reply): reply is Schema.JsonObject & { readonly repeat: string } => Predicate.isString(reply["repeat"])),
);

export const QueryOutput = inWireOrder(Schema.Union([
  FreshReply,
  TruncatedReply,
  NoteOnlyTruncatedReply,
  PendingReply,
  RepeatReply,
]));

export type QueryOutput = typeof QueryOutput.Type;

const QueryErrorSchema = Schema.Struct({ error: Schema.String });

export type QueryError = typeof QueryErrorSchema.Type;

const QueryStatusRefusal = Schema.Struct({
  error: Schema.String,
  status: LogFailure.fields.status,
  retryAfterSeconds: Schema.NullOr(Schema.Finite),
});

export const QueryFailure = Schema.Union([QueryErrorSchema, QueryStatusRefusal]);

export type QueryFailure = typeof QueryFailure.Type;

const overLimit = (maxQueries: number): QueryError => ({ error: `This answer reached the limit of ${maxQueries} distinct Warcraft Logs queries. Use the results you have and say what you could not read.` });

const refuse = (error: string) => Effect.fail<QueryFailure>({ error });

export type QueryReceipt =
  | { readonly kind: "pending"; readonly callId: string | null }
  | { readonly kind: "done"; readonly callId: string | null; readonly reply: QueryReply };

function duplicate(prior: QueryReceipt): QueryOutput {
  return Match.value(prior).pipe(
    Match.discriminatorsExhaustive("kind")({
      pending: () => ({ note: "The same query is still in progress." }),
      done: current => {
        const note = current.callId === null ? "Same query as an earlier call." : `Same query as call ${current.callId.slice(0, 40)}.`;

        return { ...current.reply, repeat: note };
      },
    }),
  );
}

export interface ReportVisibility {
  readonly names: ReadonlyMap<string, string>;
  readonly reload: (() => Operation<ReadonlyMap<string, string> | null>) | null;
}

export type Reports =
  | { readonly ok: true; readonly access: ReportVisibility | null }
  | { readonly ok: false; readonly message: string };

export type Reservation =
  | { readonly kind: "free"; readonly save: (saved: SavedQueryReply) => Operation<void>; readonly release: () => Operation<void> }
  | { readonly kind: "repeat"; readonly prior: QueryReceipt }
  | { readonly kind: "full" };

export type Asked =
  | { readonly ok: true; readonly data: Json; readonly errors: readonly string[] }
  | { readonly ok: false; readonly refusal: typeof LogFailure.Type };

export interface QueryJobs {
  readonly configured: boolean;
  readonly authorize?: (() => Operation<QueryError | null>) | undefined;
  readonly reports: (query: string, variables: Variables) => Operation<Reports>;
  readonly tokens: (query: string) => string;
  readonly reserve: (key: string, callId: string | null) => Operation<Reservation>;
  readonly ask: (text: string, variables: Variables) => Operation<Asked>;
  readonly redaction: Redaction;
  readonly callId?: string | null | undefined;
}

export class WclQuery extends Context.Service<WclQuery, QueryJobs>()("tiger/capabilities/WclQuery") {}

function runQuery(maxQueries: WclQueryLimit, args: typeof QueryInput.Type): Effect.Effect<QueryOutput, QueryFailure | Stop, WclQuery | Operations> {
  return Effect.gen(function*() {
    const jobs = yield* WclQuery;

    if (jobs.authorize !== undefined) {
      const denied = yield* jobs.authorize();

      if (denied !== null) return yield* Effect.fail(denied);
    }

    const checked = readOnlyQuery(args.query);

    if (!checked.ok) return yield* refuse(checked.message);

    if (!jobs.configured) return yield* refuse("Warcraft Logs is not set up on this bot.");

    const variables = args.variables ?? {};
    const reports = yield* jobs.reports(args.query, variables);

    if (!reports.ok) return yield* refuse(reports.message);
    const { access } = reports;
    const visibility = [...(access?.names ?? [])].sort(([left], [right]) => left.localeCompare(right));
    const key = JSON.stringify([jobs.tokens(args.query), sortedJson(variables), access?.reload != null, visibility]);
    const place = yield* jobs.reserve(key, jobs.callId ?? null);

    if (place.kind === "full") return yield* Effect.fail(overLimit(maxQueries));

    if (place.kind === "repeat") return duplicate(place.prior);

    return yield* Effect.gen(function*() {
      const read = yield* jobs.ask(checked.text, variables);

      if (!read.ok) {
        const { message, status, retryAfterSeconds } = read.refusal;

        return yield* Effect.fail<QueryFailure>({ error: message, status, retryAfterSeconds });
      }

      const data = withoutQuota(read.data);
      const hide = (names: ReadonlyMap<string, string>) => capReply(data, read.errors.map(error => decodeString(jobs.redaction.hide(error, names))), jobs.redaction, { names, check: access?.reload != null });
      let capped = hide(access?.names ?? new Map());

      if (capped === null && access?.reload != null) capped = hide((yield* access.reload()) ?? access.names);

      if (capped === null) return yield* refuse("The result has a player that I cannot hide, so I read nothing from it. Ask for less.");
      yield* place.save(capped);

      return capped.reply;
    }).pipe(Effect.onExit(exit => Exit.isSuccess(exit) ? Effect.void : place.release()));
  });
}

function queryAction(maxQueries: WclQueryLimit) {
  const wclQueryContract = defineContract({
    name: "wcl_query",
    description: description(maxQueries),
    access: WARCRAFT_LOGS_MEMBER_ACCESS.wcl_query,
    parameters: QUERY_PARAMETERS,
    chat: { arguments: "required", invalid: INVALID_QUERY } as const satisfies Chat,
    input: QueryInput,
    decodeOptions: strictFields,
    output: QueryOutput,
    failure: QueryFailure,
    annotations: { readOnly: true },
  });

  return implement(wclQueryContract, args => runQuery(maxQueries, args));
}

export const chatQuery = queryAction(WCL_QUERY_CALLS);

const liveQuery = queryAction(LIVE_QUERY_CALLS);

export function wclQueryAction(maxQueries: WclQueryLimit) {
  return maxQueries === LIVE_QUERY_CALLS ? liveQuery : chatQuery;
}
