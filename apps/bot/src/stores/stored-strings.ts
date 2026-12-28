import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeStrings = Schema.decodeUnknownOption(Schema.Array(Schema.String));

export function storedStrings(value: string): readonly string[] {
  try {
    const parsed = decodeStrings(JSON.parse(value));

    return Option.isSome(parsed) ? parsed.value : [];
  } catch {
    return [];
  }
}
