import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeCopy = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String));

export function readCopy(raw: string | undefined): Readonly<Record<string, string>> {
  try {
    const parsed = decodeCopy(JSON.parse(raw ?? "{}"));

    return Option.isSome(parsed) ? parsed.value : {};
  } catch {
    return {};
  }
}
