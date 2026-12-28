import { searchCatalog } from "@earendil-works/pi-codemode/discovery";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import type { BotSkill } from "@tiger/core/pi-bot";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const decodeSearchInput = Schema.decodeUnknownSync(Schema.Struct({
  query: Schema.String.pipe(
    Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)), SchemaTransformation.trim()),
  ),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(12))),
}));

export function findSkills(skills: readonly BotSkill[], query: string, limit: number): { readonly name: string; readonly description: string }[] {
  const catalog = {
    tools: skills.toSorted((left, right) => left.name.localeCompare(right.name, "en"))
      .map(skill => ({ name: skill.name, description: `${skill.description}\n${skill.tools.join(" ")}` })),
    namespaces: [],
  };

  return searchCatalog(catalog, query, limit).map(({ name, description }) => ({ name, description: description?.split("\n", 1)[0] ?? "" }));
}

export function skillSearch(skills: readonly BotSkill[]): CodemodeGlobal {
  return {
    name: "searchSkills",
    execute: async args => {
      const { query, limit = 6 } = decodeSearchInput(args);

      return findSkills(skills, query, limit);
    },
  };
}
