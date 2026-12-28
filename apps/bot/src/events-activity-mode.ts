import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const modeSchema = Schema.Literals(["disabled", "configured", "ready"]);

const decodeModeOption = Schema.decodeUnknownOption(modeSchema);

export type ActivityMode = typeof modeSchema.Type;

export function activityMode(value: string | undefined): ActivityMode {
  return Option.getOrElse(decodeModeOption(value), () => "disabled");
}
