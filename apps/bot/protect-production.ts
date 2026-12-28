import { protect } from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";

export const protectProduction = protect(Effect.map(Stage, stage => stage === "prod"));
