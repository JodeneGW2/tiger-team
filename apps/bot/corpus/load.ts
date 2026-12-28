import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { HISTORICAL_REVIEWS } from "./historical-reviews.ts";
import { NEW_CASES } from "./new-cases.ts";
import { corpusCase, historicalInput, historicalReview, type CorpusCase, type Turn } from "./schema.ts";

const INPUTS = new URL("./historical-inputs.json", import.meta.url);

const decodeHistoricalInputs = Schema.decodeUnknownSync(Schema.Array(historicalInput), strictFields);

const decodeHistoricalReview = Schema.decodeUnknownSync(historicalReview, strictFields);

const decodeCorpusCase = Schema.decodeUnknownSync(corpusCase, strictFields);

function joinTurns(before: readonly Turn[], own: readonly Turn[]): Turn[] {
  return [...before, ...own.map(item => item.replyTo === undefined ? item : { ...item, replyTo: item.replyTo + before.length })];
}

export function loadCorpus(): CorpusCase[] {
  const inputs = decodeHistoricalInputs(JSON.parse(readFileSync(INPUTS, "utf8")));
  const byId = new Map(inputs.map(item => [item.id, item]));

  const historical = inputs.map(input => {
    const written = HISTORICAL_REVIEWS.get(input.id);

    if (written === undefined) throw new Error(`Row ${input.id} has no review`);
    const reviewed = decodeHistoricalReview(written);

    const earlier = reviewed.follows.flatMap(id => {
      const found = byId.get(id);

      if (found === undefined) throw new Error(`Row ${input.id} follows an unknown row ${id}`);

      return found.turns;
    });

    const own = input.turns.map((item, index) => index === input.turns.length - 1 && reviewed.attachments.length > 0 ? { ...item, attachments: reviewed.attachments } : item);

    return decodeCorpusCase({
      id: input.id, source: "historical", observed: input.observed, title: reviewed.title, completeness: reviewed.completeness,
      world: reviewed.world, turns: joinTurns(earlier, own), faults: [], expect: reviewed.expect,
    });
  });

  return [...historical, ...NEW_CASES.map(item => decodeCorpusCase(item))];
}
