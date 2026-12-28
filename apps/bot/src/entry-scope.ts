import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

export class EntryScope extends Context.Service<EntryScope, Scope.Scope>()("tiger/EntryScope") {
  static readonly layer = Layer.effect(EntryScope, Effect.scope);
}
