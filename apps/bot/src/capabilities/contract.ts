import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { D1Failed } from "../stores/d1.ts";
import type { LeaseLost } from "./lease.ts";

type PlainSchema = Schema.Codec<unknown, unknown, never, never>;

interface Annotations {
  readonly readOnly: boolean;
  readonly destructive?: boolean;
  readonly idempotent?: boolean;
  readonly openWorld?: boolean;
}

export const INTERNAL_READ_ANNOTATIONS = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const satisfies Annotations;

export const EXTERNAL_READ_ANNOTATIONS = { readOnly: true, destructive: false, idempotent: true, openWorld: true } as const satisfies Annotations;

export const Refusal = Schema.Struct({ error: Schema.String });

export const refuse = (error: string) => Effect.fail({ error });

export const strictFields = { onExcessProperty: "error" } as const;

export function inWireOrder<S extends PlainSchema>(schema: S) {
  const check = Schema.decodeUnknownOption(schema, strictFields);

  return Schema.declare((value): value is S["Type"] => Option.isSome(check(value)));
}

export interface Contract {
  readonly name: string;
  readonly description: string;
  readonly input: PlainSchema;
  readonly decodeOptions?: typeof strictFields;
  readonly output: PlainSchema;
  readonly failure: PlainSchema;
  readonly annotations: Annotations;
}

type InputOf<C extends Contract> = C["input"]["Type"];

type ArgumentsOf<C extends Contract> = C["input"]["Encoded"];

export type OutputOf<C extends Contract> = C["output"]["Type"];

export type FailureOf<C extends Contract> = C["failure"]["Type"];

export interface OperationRegistry {}

export type Operations = OperationRegistry extends { readonly services: infer S } ? S : never;

export type Stop = D1Failed | LeaseLost;

export type Operation<A, E = never, R = Operations> = Effect.Effect<A, Stop | E, R>;

export interface Capability<C extends Contract, R, E extends FailureOf<C> | Stop = FailureOf<C>> {
  readonly contract: C;
  readonly handler: (input: InputOf<C>) => Effect.Effect<OutputOf<C>, E, R>;
}

export function defineContract<const C extends Contract>(contract: C): C {
  return contract;
}

export function lazyValue<T>(build: () => T): () => T {
  let cached: Option.Option<T> = Option.none();

  return () => {
    if (Option.isSome(cached)) return cached.value;

    const value = build();

    cached = Option.some(value);

    return value;
  };
}

export function implement<C extends Contract, R, E extends FailureOf<C> | Stop = FailureOf<C>>(contract: C, handler: (input: InputOf<C>) => Effect.Effect<OutputOf<C>, E, R>): Capability<C, R, E> {
  return { contract, handler };
}

export function whenApproved<T, A, E, R, B, F, S>(confirm: boolean | undefined, target: T, gate: { readonly approved: (target: T) => Effect.Effect<A, E, R>; readonly proposed: (target: T) => Effect.Effect<B, F, S> }): Effect.Effect<A | B, E | F, R | S> {
  return confirm === true ? gate.approved(target) : gate.proposed(target);
}

export function lenientText<S extends Schema.Codec<string, string | number, never, never>>(schema: S, fallback: string) {
  return schema.pipe(Schema.catchDecoding(() => Effect.succeedSome(fallback)), Schema.withDecodingDefaultKey(Effect.succeed(fallback)));
}

export function lenientOptional<S extends PlainSchema>(schema: S) {
  return Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));
}

export class RequestTime extends Context.Service<RequestTime, { readonly now: string }>()("tiger/capabilities/RequestTime") {}

export class InvalidInput extends Schema.TaggedError<InvalidInput>()("InvalidInput", {
  capability: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

function toInvalidInput(capability: string, error: Schema.SchemaError): InvalidInput {
  const { issue, message } = error;
  const cause = Predicate.isTagged(issue, "InvalidValue") ? issue.annotations?.cause : undefined;

  return new InvalidInput({ capability, message, cause });
}

export function decodeInput<C extends Contract>(contract: C, input: Schema.Json | ArgumentsOf<C>): Result.Result<InputOf<C>, InvalidInput> {
  const checked = Schema.decodeUnknownResult(contract.input)(input, contract.decodeOptions);

  return Result.isSuccess(checked) ? Result.succeed(checked.success) : Result.fail(toInvalidInput(contract.name, checked.failure));
}

export function checkInput<C extends Contract>(contract: C, input: Schema.Json | ArgumentsOf<C>): InvalidInput | null {
  const checked = decodeInput(contract, input);

  return Result.isFailure(checked) ? checked.failure : null;
}

export function runDecoded<C extends Contract, R, E extends FailureOf<C> | Stop, P>(capability: Capability<C, R, E>, decoded: InputOf<C>, services: Context.Context<P>): Effect.Effect<OutputOf<C>, E, Exclude<R, P>> {
  return Effect.suspend(() => capability.handler(decoded)).pipe(Effect.provideContext(services));
}

export function runEffect<C extends Contract, R, E extends FailureOf<C> | Stop, P>(capability: Capability<C, R, E>, input: Schema.Json | ArgumentsOf<C>, services: Context.Context<P>): Effect.Effect<OutputOf<C>, E | InvalidInput, Exclude<R, P>> {
  const { contract } = capability;

  return Schema.decodeUnknownEffect(contract.input)(input, contract.decodeOptions).pipe(
    Effect.mapError(error => toInvalidInput(contract.name, error)),
    Effect.flatMap(decoded => runDecoded(capability, decoded, services)),
  );
}
