import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

type Scalar = string | number | boolean | null | undefined;

function isField(value: unknown): value is Schema.Tree<Scalar> {
  if (value === null || value === undefined || Predicate.isString(value) || Predicate.isBoolean(value)) return true;

  if (Predicate.isNumber(value)) return Number.isFinite(value);

  return Array.isArray(value) ? Array.from(value).every(isElement) : isRecordReply(value);
}

function isElement(value: unknown): value is Schema.Tree<Scalar> {
  return value !== undefined && isField(value);
}

function isRecordReply(value: unknown): value is Schema.TreeRecord<Scalar> {
  if (!Predicate.isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);

  return (prototype === null || prototype === Object.prototype) && Object.values(value).every(isField);
}

export const RecordReply = Schema.declare(isRecordReply);
