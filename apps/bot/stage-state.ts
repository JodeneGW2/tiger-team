import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { requireTestStage } from "./test-stage.ts";

export const stageState = Layer.unwrap(Effect.map(Stage, (stage) => {
  if (stage !== "prod") {
    requireTestStage(stage);

    return Alchemy.localState();
  }

  return Cloudflare.state().pipe(Layer.provide(Layer.effect(
    AlchemyContext,
    Effect.map(AlchemyContext, (context) => ({ ...context, updateStateStore: false })),
  )));
}));
