import { nonNegativeInt, positiveInt } from "@tiger/core/schema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Raider } from "./loot-system-steps.ts";

const nonEmptyString = Schema.String.check(Schema.isMinLength(1));

const raiderSchema = Schema.Struct({
  name: nonEmptyString,
  claim: nonEmptyString,
  credit: nonEmptyString,
  turn: nonEmptyString,
  out: nonNegativeInt,
  reason: nonEmptyString,
});

const scenarioSchema = Schema.Struct({
  id: nonEmptyString,
  label: nonEmptyString,
  note: nonEmptyString,
  people: Schema.Array(raiderSchema).check(
    Schema.isMinLength(1),
    Schema.makeFilter((people: readonly Raider[]) => people.filter(person => person.out === 0).length === 1),
  ),
});

export type Scenario = typeof scenarioSchema.Type;

const scenariosSchema = Schema.Array(scenarioSchema).check(Schema.isMinLength(1));

const fractionSchema = Schema.Struct({
  num: Schema.Int,
  den: positiveInt,
});

const claimantSchema = Schema.Struct({
  name: nonEmptyString,
  credit: fractionSchema,
  turn: positiveInt,
});

const claimantsSchema = Schema.Array(claimantSchema).check(Schema.isMinLength(2));

const ledgerSchema = Schema.Struct({
  id: nonEmptyString,
  claimants: claimantsSchema,
});

const ledgersSchema = Schema.Array(ledgerSchema).check(Schema.isMinLength(1));

const decodeScenariosJson = Schema.decodeUnknownOption(Schema.fromJsonString(scenariosSchema));

export const decodeContestClaimants = Schema.decodeUnknownOption(Schema.fromJsonString(claimantsSchema));

export const decodeLedgers = Schema.decodeUnknownOption(Schema.fromJsonString(ledgersSchema));

export function decodeScenarios(input: string, checkCount: number): Option.Option<readonly Scenario[]> {
  if (!Number.isSafeInteger(checkCount) || checkCount < 1) return Option.none();

  return decodeScenariosJson(input).pipe(
    Option.filter(scenarios => scenarios.every(scenario => scenario.people.every(person => person.out <= checkCount))),
  );
}
