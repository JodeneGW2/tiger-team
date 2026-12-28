import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TOOL_RESULT_BYTES } from "@tiger/core/pi-bot";
import { AGENT_TOOLS } from "../agent-tool-registry.ts";
import { defineContract, implement } from "./contract.ts";
import { orderParameters, strictParameters } from "./effect-parameters.ts";

export interface Skill {
  readonly name: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly uses: readonly string[];
  readonly body: string;
  readonly audience?: "member" | "officer" | undefined;
}

export interface SkillReference {
  readonly id: string;
  readonly skill: string;
  readonly description: string;
  readonly body: string;
  readonly audience?: "member" | "officer" | undefined;
}

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const nameLimit = 41;

const referenceLimit = 83;

const maxIds = 8;

function skillIds(limit: number) {
  const ids = Schema.ArrayEnsure(Schema.String.check(Schema.isMaxLength(limit))).check(Schema.isMaxLength(maxIds));

  return Schema.optionalKey(Schema.NullOr(ids));
}

const readSkillArguments = Schema.Struct({
  names: skillIds(nameLimit),
  references: skillIds(referenceLimit),
}).check(Schema.makeFilter(({ names, references }) => Boolean(names?.length || references?.length)));

function selection(limit: number, description: string) {
  const value = Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(limit));

  return Schema.optionalKey(Schema.Union([value, Schema.Array(value).check(Schema.isMaxLength(maxIds))]).annotate({ description }));
}

const skillParameters = Schema.Struct({
  names: selection(nameLimit, "A skill name, or a list of skill names."),
  references: selection(referenceLimit, "A reference id from availableReferences of a skill, such as raid-logs/queries, or a list of ids."),
}).check(Schema.isMinProperties(1));

type Piece = { readonly kind: "skill"; readonly skill: Skill } | { readonly kind: "reference"; readonly reference: SkillReference };

const pieceName = (piece: Piece): string => piece.kind === "skill" ? piece.skill.name : piece.reference.id;

const Strings = Schema.Array(Schema.String);

const Answer = Schema.Struct({
  skills: Schema.Array(Schema.Struct({
    name: Schema.String, tools: Strings, instructions: Schema.String,
    availableReferences: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, description: Schema.String, bytes: Schema.Int }))),
  })),
  references: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, instructions: Schema.String }))),
  unknown: Strings,
  unknownReferences: Schema.optional(Strings),
  available: Schema.optional(Strings),
  deferred: Schema.optional(Schema.Struct({ names: Strings, references: Strings, why: Schema.String })),
});

export class VisibleGuides extends Context.Service<VisibleGuides, {
  readonly allowed: readonly Skill[];
  readonly references: readonly SkillReference[];
}>()("tiger/capabilities/VisibleGuides") {}

const readSkillContract = defineContract({
  access: AGENT_TOOLS.read_skill,
  output: Answer,
  annotations: { readOnly: true },
  failure: Schema.Struct({ error: Schema.String }),
  name: "read_skill",
  description: "Load one or more skills by name. Skills give the rules, exact tool inputs, and how to read the result. In code mode, find skill names with searchSkills. Load each relevant skill before you use its tools. A skill can list availableReferences: load one only when you need its recipe, with references: [id]. When the answer lists deferred names or references, read them with a second call.",
  parameters: orderParameters(strictParameters(skillParameters)),
  input: readSkillArguments,
  chat: { arguments: "required", json: "plain", invalid: "Give the name of a skill, or a list of up to 8 names. A reference needs its id, such as raid-logs/queries. Read at most 8 names and 8 references in one call." },
});

export const readSkillAction = implement(readSkillContract, values => Effect.gen(function*() {
  const { allowed, references } = yield* VisibleGuides;
  const names = [...new Set(values.names)];
  const ids = [...new Set(values.references)];
  const found = names.map(name => allowed.find(skill => skill.name === name));
  const foundReferences = ids.map(id => references.find(reference => reference.id === id));
  const unknown = names.filter((_name, index) => found[index] === undefined);
  const unknownReferences = ids.filter((_id, index) => foundReferences[index] === undefined);

  const pieces: Piece[] = [
    ...found.flatMap(skill => skill === undefined ? [] : [{ kind: "skill", skill } as const]),
    ...foundReferences.flatMap(reference => reference === undefined ? [] : [{ kind: "reference", reference } as const]),
  ];

  const entry = (skill: Skill) => {
    const available = references.filter(reference => reference.skill === skill.name).map(reference => ({ id: reference.id, description: reference.description, bytes: byteLength(reference.body) }));

    return { name: skill.name, tools: [...skill.tools, ...skill.uses], instructions: skill.body, availableReferences: available.length === 0 ? undefined : available };
  };

  const answer = (count: number): typeof Answer.Type => {
    const loaded = pieces.slice(0, count);
    const rest = pieces.slice(count);
    const restNames = rest.flatMap(piece => piece.kind === "skill" ? [piece.skill.name] : []);
    const restReferences = rest.flatMap(piece => piece.kind === "reference" ? [piece.reference.id] : []);

    return {
      skills: loaded.flatMap(piece => piece.kind === "skill" ? [entry(piece.skill)] : []),
      references: ids.length === 0 ? undefined : loaded.flatMap(piece => piece.kind === "reference" ? [{ id: piece.reference.id, instructions: piece.reference.body }] : []),
      unknown,
      unknownReferences: unknownReferences.length === 0 ? undefined : unknownReferences,
      available: found.includes(undefined) ? allowed.map(skill => skill.name) : undefined,
      deferred: rest.length === 0 ? undefined : { names: restNames, references: restReferences, why: `One answer holds at most ${TOOL_RESULT_BYTES} bytes. Call read_skill again with these names and references, a few at a time.` },
    };
  };

  const first = pieces[0];

  if (first === undefined) return answer(0);

  for (let count = pieces.length; count > 0; count -= 1) {
    const result = answer(count);

    if (byteLength(JSON.stringify(result)) <= TOOL_RESULT_BYTES) return result;
  }

  return yield* Effect.fail({ error: `${pieceName(first)} alone is larger than one answer can hold. Tell the member that you could not read it.` });
}));
