import { existsSync, readFileSync } from "node:fs";
import { positiveInt, strictFields } from "@tiger/core/schema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const tooltipSchema = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  tooltip: Schema.optional(Schema.NullOr(Schema.String)),
});

export const answerSchema = Schema.Struct({
  id: positiveInt,
  name: Schema.NullOr(Schema.String),
  tooltip: Schema.String,
});

export type TooltipResponse = typeof tooltipSchema.Type;

export type Answer = typeof answerSchema.Type;

export const decodeTooltip = Schema.decodeUnknownOption(tooltipSchema);

export const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(answerSchema), strictFields);

export async function readTooltipResponse(id: number, response: Response): Promise<Answer> {
  if (response.status === 404) return { id, name: null, tooltip: "" };

  if (!response.ok) throw new Error(`Stopped: HTTP ${response.status} for recipe ${id}`);

  let raw: unknown;

  try {
    raw = await response.json();
  } catch {
    throw new Error(`Stopped: invalid tooltip response for recipe ${id}`);
  }

  const body = decodeTooltip(raw);

  if (Option.isNone(body)) throw new Error(`Stopped: invalid tooltip response for recipe ${id}`);

  return { id, name: body.value.name ?? null, tooltip: body.value.tooltip ?? "" };
}

export function readCraftCache(cacheFile: string): Map<number, Answer> {
  const answers = new Map<number, Answer>();

  if (!existsSync(cacheFile)) return answers;

  for (const [index, line] of readFileSync(cacheFile, "utf8").split("\n").entries()) {
    if (line === "") continue;
    const parsed = decodeAnswer(line);

    if (Option.isNone(parsed)) throw new Error(`Invalid craft cache entry at ${cacheFile}:${index + 1}`);
    answers.set(parsed.value.id, parsed.value);
  }

  return answers;
}
