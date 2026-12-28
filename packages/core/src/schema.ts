import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type * as SchemaAST from "effect/SchemaAST";

export const strictFields: SchemaAST.ParseOptions = { onExcessProperty: "error" };

export const ISO_DATETIME_OFFSET_PATTERN = /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))$/u;

export const nonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const looseObject = Schema.Record(Schema.String, Schema.Unknown);

export function looseStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [looseObject]);
}

export function strictStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  const allowed = new Set(Object.keys(fields));

  return looseObject.check(Schema.makeFilter(value => Object.keys(value).every(key => allowed.has(key)))).pipe(
    Schema.decodeTo(Schema.Struct(fields), SchemaTransformation.passthroughSupertype()),
  );
}

export function isValidUrl(value: string): boolean {
  try {
    new URL(value);

    return true;
  } catch {
    return false;
  }
}

export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);

    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

const ISO_DATE_PATTERN = /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))$/u;

export const isoDateString = Schema.String.check(Schema.isPattern(ISO_DATE_PATTERN));
