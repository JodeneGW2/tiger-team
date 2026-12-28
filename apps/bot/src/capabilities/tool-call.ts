import * as Schema from "effect/Schema";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";

export type Call = Parameters<ReadOnlyTextTool["run"]>[1];

export function callIdOrNew(id: string | undefined): string {
  return id ?? crypto.randomUUID();
}

export type JsonMode = "strict" | "plain" | "ignore";

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

export function parseArguments(raw: string, mode?: JsonMode | "agent"): Schema.Json {
  if (mode === "ignore") return null;

  try {
    const parsed: unknown = mode === undefined
      ? JSON.parse(raw, (key, value) => key === "__proto__" ? undefined : value)
      : JSON.parse(raw);

    return decodeJson(parsed);
  } catch (error) {
    if (mode === "strict") {
      if (error instanceof SyntaxError) throw error;

      throw new SyntaxError("Invalid JSON value", { cause: error });
    }

    return mode === "agent" ? {} : null;
  }
}
