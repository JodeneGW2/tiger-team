import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { type Contract, strictFields } from "./contract.ts";

function isJsonContainer(value: Schema.Json | undefined): value is Schema.JsonArray | Schema.JsonObject {
  return Predicate.isObjectOrArray(value);
}

function isJsonArray(value: Schema.Json): value is Schema.JsonArray {
  return Array.isArray(value);
}

function hasPlainRecords(value: Schema.Json): boolean {
  const pending: (Schema.Json | undefined)[] = [value];
  const seen = new WeakSet<object>();

  while (pending.length > 0) {
    const current = pending.pop();

    if (!isJsonContainer(current) || seen.has(current)) continue;
    seen.add(current);

    if (isJsonArray(current)) {
      if (Object.getPrototypeOf(current) !== Array.prototype || Object.getOwnPropertyNames(current).length !== current.length + 1) return false;

      for (let i = 0; i < current.length; i++) pending.push(current[i]);
    } else {
      const prototype = Object.getPrototypeOf(current);

      if (prototype !== null && prototype !== Object.prototype) return false;

      for (const child of Object.values(current)) pending.push(child);
    }
  }

  return true;
}

export const PlainJsonInput = Schema.Json.check(Schema.makeFilter(hasPlainRecords));

export function jsonInputWithMessage<S extends Contract["input"]>(fields: S, message: string) {
  const invalid = Effect.fail(new SchemaIssue.InvalidValue({ message }));

  return PlainJsonInput.pipe(Schema.decodeTo(fields), Schema.catchDecoding(() => invalid));
}

const ISO_DATE_PATTERN = /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))$/u;

export const CalendarDate = Schema.String.check(
  Schema.isPattern(ISO_DATE_PATTERN).annotate({ toJsonSchema: () => [{ format: "date", pattern: ISO_DATE_PATTERN.source }, true] as const }),
);

export const IgnoredArguments = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.Undefined,
    SchemaTransformation.transform<undefined, unknown>({
      decode: () => undefined,
      encode: () => undefined,
    }),
  ),
);

const EmptyFields = Schema.Record(Schema.String, Schema.Never);

export function emptyParameters(): JsonSchema.JsonSchema {
  return effectParameters(EmptyFields, strictFields);
}

const isJsonValue = Schema.is(Schema.Json);

export function ownAction(value: Schema.Json): string | undefined {
  if (!Predicate.isObject(value) || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);

  if ((prototype !== null && prototype !== Object.prototype) || !isJsonValue(value)) return undefined;
  const descriptor: TypedPropertyDescriptor<Schema.Json> | undefined = Object.getOwnPropertyDescriptor(value, "action");
  const action = descriptor?.value;

  return Predicate.isString(action) ? action : undefined;
}

const KEYWORD_ORDER = [
  "$schema", "default", "minItems", "maxItems", "type", "properties", "items", "required", "additionalProperties", "exclusiveMinimum", "minimum", "maximum",
];

export function orderParameters(schema: JsonSchema.JsonSchema, fields = false): JsonSchema.JsonSchema {
  const ordered: JsonSchema.JsonSchema = {};
  const entries = Object.entries(schema);

  if (!fields) {
    const rank = (key: string) => {
      if (key === "anyOf") return KEYWORD_ORDER.length + 1;
      const index = KEYWORD_ORDER.indexOf(key);

      return index < 0 ? KEYWORD_ORDER.length : index;
    };

    entries.sort(([left], [right]) => rank(left) - rank(right));
  }

  for (const [key, value] of entries) {
    if (!fields && key === "enum" && Array.isArray(value) && value.length === 1) {
      ordered.const = value[0];
      continue;
    }

    if (!fields && key === "anyOf" && Array.isArray(value)) {
      ordered[key] = value.map(branch => Predicate.isObject(branch) && !Array.isArray(branch) ? orderParameters(branch) : branch);
      continue;
    }

    ordered[key] = Predicate.isObject(value) && !Array.isArray(value)
      ? orderParameters(value, !fields && key === "properties")
      : value;
  }

  return ordered;
}

export const trimmedResult = Schema.isTrimmed().annotate({ toJsonSchema: () => [{}, true] as const });

export function trimmed(...checks: Parameters<typeof Schema.String.check>) {
  return Schema.String.pipe(Schema.decodeTo(Schema.String.check(trimmedResult, ...checks), SchemaTransformation.trim()));
}

export function trimmedCodePoints(min: number, max: number) {
  return Schema.String.pipe(Schema.decodeTo(
    Schema.String.check(Schema.isMinCodePoints(min), Schema.isMaxCodePoints(max), trimmedResult),
    SchemaTransformation.trim(),
  ));
}

function stringRange(min: number, max: number) {
  const minimum = Schema.isMinLength(min).annotate({ toJsonSchema: () => [{ minLength: min }, true] as const });

  return Schema.String.check(minimum, Schema.isMaxLength(max));
}

export function trimmedRange(min: number, max: number) {
  return Schema.String.pipe(Schema.decodeTo(
    stringRange(min, max).check(trimmedResult),
    SchemaTransformation.trim(),
  ));
}

export function effectParameters(
  input: Contract["input"],
  decodeOptions?: typeof strictFields,
): JsonSchema.JsonSchema {
  const encoded = Schema.toJsonSchemaDocument(input, decodeOptions);
  const decoded = Schema.toJsonSchemaDocument(Schema.toType(input), decodeOptions);

  if (encoded.schema.type !== "object" || decoded.schema.type !== "object") {
    throw new Error("Tool parameters require an object Effect schema.");
  }

  const properties = Predicate.isObject(decoded.schema.properties) && !Array.isArray(decoded.schema.properties) ? decoded.schema.properties : {};
  const { required, additionalProperties, ...root } = encoded.schema;
  const parameters: JsonSchema.JsonSchema = { ...root, properties };

  if (Array.isArray(required) && required.length > 0) parameters.required = required;

  if (additionalProperties !== undefined) parameters.additionalProperties = additionalProperties;

  if (Object.keys(decoded.definitions).length > 0) parameters.$defs = decoded.definitions;

  return parameters;
}

export function strictParameters(input: Contract["input"]): JsonSchema.JsonSchema {
  return { $schema: "https://json-schema.org/draft/2020-12/schema", ...effectParameters(input, strictFields) } as const;
}

export function openParameters(input: Contract["input"]): JsonSchema.JsonSchema {
  const { additionalProperties: _, ...parameters } = effectParameters(input);

  return parameters;
}
