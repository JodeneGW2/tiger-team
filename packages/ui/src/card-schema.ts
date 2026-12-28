import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

interface CardComponent {
  readonly props: Schema.Decoder<unknown>;
  readonly strict?: boolean;
}

type CardComponents = Readonly<Record<string, CardComponent>>;

const STRICT_FIELDS: SchemaAST.ParseOptions = { onExcessProperty: "error" };

const isNamedSpec = Schema.is(Schema.Struct({ type: Schema.String, props: Schema.Unknown }));

export interface CardCatalog<Components extends CardComponents> {
  readonly data: { readonly components: Components };
  validate<Spec extends { readonly type: string; readonly props: Schema.Json } | { readonly type: string; readonly props: Readonly<Record<string, unknown>> }>(
    spec: Spec,
  ): { readonly success: boolean };
}

export const cardSchema = {
  createCatalog<const Components extends CardComponents>(catalog: { readonly components: Components }): CardCatalog<Components> {
    const decoders = new Map<string, ReturnType<typeof Schema.decodeUnknownOption>>();

    for (const [name, component] of Object.entries(catalog.components)) {
      decoders.set(name, Schema.decodeUnknownOption(component.props, component.strict ? STRICT_FIELDS : undefined));
    }

    return {
      data: catalog,
      validate(spec) {
        if (!isNamedSpec(spec)) return { success: false };
        const decode = decoders.get(spec.type);

        return { success: decode !== undefined && Option.isSome(decode(spec.props)) };
      },
    };
  },
};
