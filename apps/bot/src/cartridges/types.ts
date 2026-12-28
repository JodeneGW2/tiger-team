import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { ToolAccess } from "../agent-tool-registry.ts";
import type { Contract } from "../capabilities/contract.ts";

export type CartridgeAudience = "member" | "officer";

const progressInputSchema = Schema.Record(Schema.String, Schema.Unknown);

export type ProgressInput = typeof progressInputSchema.Type;

export type ProgressLine = string | null | ((input: ProgressInput, said: string) => string);

const decodeProgressName = Schema.decodeUnknownOption(Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isPattern(/^[\p{L}\p{N} '’.,:+-]{1,40}$/u), Schema.makeFilter(name => !/\d{6,}/u.test(name))),
    SchemaTransformation.trim(),
  ),
));

export const namedProgress = (
  key: string,
  withName: (name: string) => string,
  otherwise: string,
): ProgressLine => (input, said) => {
  const name = decodeProgressName(input[key]);

  return Option.isSome(name) && said.toLowerCase().includes(name.value.toLowerCase()) ? withName(name.value) : otherwise;
};

export type CartridgePlacement =
  | { readonly afterGroup: string; readonly afterTool: string }
  | { readonly beforeGroup: string; readonly beforeTool: string };

export interface CartridgeSkillReference {
  readonly file: string;
  readonly markdown: string;
}

export interface CartridgeSkill {
  readonly file: string;
  readonly markdown: string;
  readonly references?: readonly CartridgeSkillReference[] | undefined;
}

export interface CartridgeReportPrompt {
  readonly kindLabel: string;
  readonly guidance?: string | undefined;
  readonly sourceUses: readonly string[];
  readonly note?: string | undefined;
  readonly cardGuidance?: string | undefined;
  readonly canvasExample?: string | undefined;
  readonly sourceExample?: string | undefined;
  readonly composerGuidance?: string | undefined;
}

export type SourcePromptRule = string | ((availableTools: ReadonlySet<string>) => string);

export interface CartridgeSourcesPrompt {
  readonly leadInline?: readonly SourcePromptRule[] | undefined;
  readonly lead?: readonly SourcePromptRule[] | undefined;
  readonly inline?: readonly SourcePromptRule[] | undefined;
  readonly rules?: readonly SourcePromptRule[] | undefined;
}

export interface CartridgeMemberRecordPrompt {
  readonly read?: string | undefined;
  readonly skill?: string | undefined;
  readonly note?: string | undefined;
}

export interface SharedCartridgePrompt {
  readonly sources?: CartridgeSourcesPrompt | undefined;
  readonly report?: CartridgeReportPrompt | undefined;
}

export interface MemberOnlyCartridgePrompt {
  readonly activeMemberVisibility?: readonly string[] | undefined;
  readonly privacyVisibilityRules?: readonly string[] | undefined;
  readonly memberRecords?: CartridgeMemberRecordPrompt | undefined;
}

export type MemberCartridgePrompt = SharedCartridgePrompt & MemberOnlyCartridgePrompt;

export type OfficerCartridgePrompt = SharedCartridgePrompt & {
  readonly [Key in keyof MemberOnlyCartridgePrompt]?: never;
};

export type CartridgePrompt<Audience extends CartridgeAudience = CartridgeAudience> =
  Audience extends "officer" ? OfficerCartridgePrompt : MemberCartridgePrompt;

export interface BotCartridgeDefinition<
  Id extends string = string,
  Audience extends CartridgeAudience = CartridgeAudience,
  Contracts extends readonly Contract[] = readonly Contract[],
  Access extends Readonly<Record<string, ToolAccess>> = Readonly<Record<string, ToolAccess>>,
  Progress extends Readonly<Record<string, ProgressLine>> = Readonly<Record<string, ProgressLine>>,
> {
  readonly id: Id;
  readonly audience: Audience;
  readonly placement?: CartridgePlacement | undefined;
  readonly contracts: Contracts;
  readonly access: Access;
  readonly progress: Progress;
  readonly skills?: readonly CartridgeSkill[] | undefined;
  readonly prompt?: CartridgePrompt<Audience> | undefined;
}

const MEMBER_ONLY_PROMPT_KEYS: Readonly<Record<keyof MemberOnlyCartridgePrompt, true>> = {
  activeMemberVisibility: true,
  privacyVisibilityRules: true,
  memberRecords: true,
};

function assertCartridgeAudience(definition: BotCartridgeDefinition): void {
  if (definition.audience !== "member" && definition.prompt !== undefined) {
    for (const [field, value] of Object.entries(definition.prompt)) {
      if (Object.hasOwn(MEMBER_ONLY_PROMPT_KEYS, field) && value !== undefined) {
        throw new Error(`Bot cartridge ${definition.id} with audience ${definition.audience} cannot declare ${field}.`);
      }
    }
  }

  for (const [name, access] of Object.entries(definition.access)) {
    if (definition.audience === "member" && access.who !== "member") {
      throw new Error(`Bot cartridge ${definition.id} with audience member cannot declare non-member tool ${name} (who: ${access.who}).`);
    }

    if (definition.audience === "officer" && access.who === "member") {
      throw new Error(`Bot cartridge ${definition.id} with audience officer cannot declare member tool ${name}.`);
    }
  }
}

function assertContractKeys(
  cartridgeId: string,
  label: "access" | "progress",
  record: Readonly<Record<string, ToolAccess | ProgressLine>>,
  contractNames: ReadonlySet<string>,
): void {
  for (const name of Object.keys(record)) {
    if (!contractNames.has(name)) {
      throw new Error(`Bot cartridge ${cartridgeId} declares ${label} for unknown tool ${name}.`);
    }
  }

  for (const name of contractNames) {
    if (!Object.hasOwn(record, name)) {
      throw new Error(`Bot cartridge ${cartridgeId} is missing ${label} for tool ${name}.`);
    }
  }
}

type ContractNames<Contracts extends readonly Contract[]> = Contracts[number]["name"];

export function defineCartridgeDefinition<
  const Id extends string,
  const Audience extends CartridgeAudience,
  const Contracts extends readonly Contract[],
  const Access extends Readonly<Record<ContractNames<Contracts>, ToolAccess>>,
  const Progress extends Readonly<Record<ContractNames<Contracts>, ProgressLine>>,
>(
  definition: BotCartridgeDefinition<Id, Audience, Contracts, Access, Progress>,
): BotCartridgeDefinition<Id, Audience, Contracts, Access, Progress> {
  assertCartridgeAudience(definition);

  const contractNames = new Set(definition.contracts.map(contract => contract.name));

  if (contractNames.size !== definition.contracts.length) {
    throw new Error(`Bot cartridge ${definition.id} declares duplicate contract names.`);
  }

  assertContractKeys(definition.id, "access", definition.access, contractNames);
  assertContractKeys(definition.id, "progress", definition.progress, contractNames);

  return definition;
}

export type CartridgeToolGroupResult<R> =
  | readonly ReadOnlyTextTool<Error, R>[]
  | Effect.Effect<readonly ReadOnlyTextTool<Error, R>[], never, R>;

export interface BotCartridgeRuntime<Id extends string = string, Context = never, R = never> {
  readonly id: Id;
  readonly audience: CartridgeAudience;
  readonly placement?: CartridgePlacement | undefined;
  readonly buildTools: (
    context: Context,
    listed: () => readonly ReadOnlyTextTool<Error, R>[],
  ) => CartridgeToolGroupResult<R>;
}

export function defineCartridgeRuntime<const Id extends string, Context, R = never>(
  runtime: BotCartridgeRuntime<Id, Context, R>,
): BotCartridgeRuntime<Id, Context, R> {
  return runtime;
}

export interface CartridgeRegistry<
  Definitions extends readonly BotCartridgeDefinition[],
  Access extends Readonly<Record<string, ToolAccess>>,
  Progress extends Readonly<Record<string, ProgressLine>>,
> {
  readonly definitions: Definitions;
  readonly access: Access;
  readonly progress: Progress;
  readonly with: <const Next extends BotCartridgeDefinition>(
    cartridge: Next,
  ) => CartridgeRegistry<readonly [...Definitions, Next], Access & Next["access"], Progress & Next["progress"]>;
}

function makeCartridgeRegistry<
  const Definitions extends readonly BotCartridgeDefinition[],
  const Access extends Readonly<Record<string, ToolAccess>>,
  const Progress extends Readonly<Record<string, ProgressLine>>,
>(
  definitions: Definitions,
  access: Access,
  progress: Progress,
): CartridgeRegistry<Definitions, Access, Progress> {
  return {
    definitions,
    access,
    progress,
    with: cartridge => {
      assertCartridgeAudience(cartridge);

      if (definitions.some(existing => existing.id === cartridge.id)) {
        throw new Error(`Duplicate bot cartridge id: ${cartridge.id}.`);
      }

      for (const name of Object.keys(cartridge.access)) {
        if (Object.hasOwn(access, name)) {
          throw new Error(`Duplicate bot cartridge tool access: ${name}.`);
        }
      }

      return makeCartridgeRegistry(
        [...definitions, cartridge] as const,
        { ...access, ...cartridge.access },
        { ...progress, ...cartridge.progress },
      );
    },
  };
}

export function createCartridgeRegistry() {
  return makeCartridgeRegistry([] as const, {} as const, {} as const);
}

export type OrderedPlacement =
  | { readonly afterKey?: string | undefined; readonly beforeKey?: undefined }
  | { readonly afterKey?: undefined; readonly beforeKey: string };

export function mergeOrderedItems<Item>(
  legacy: readonly Item[],
  additions: readonly (OrderedPlacement & { readonly items: readonly Item[] })[],
  keyOf: (item: Item) => string,
): Item[] {
  const merged = [...legacy];

  for (const addition of additions) {
    const anchor = addition.beforeKey ?? addition.afterKey;

    if (anchor === undefined) {
      merged.push(...addition.items);
      continue;
    }

    const index = merged.findIndex(item => keyOf(item) === anchor);

    if (index === -1) {
      throw new Error(`Cartridge placement anchor not found: ${anchor}.`);
    }

    merged.splice(addition.beforeKey !== undefined ? index : index + 1, 0, ...addition.items);
  }

  return merged;
}
