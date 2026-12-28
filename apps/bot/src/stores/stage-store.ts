import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Value } from "@tiger/core/d1-types";
import { D1Failed, tryD1 } from "./d1.ts";

export type StageValue = string | number | null;

export type StageRow = Readonly<Record<string, D1Value>>;

export interface StagePreparedStatement {
  bind(...values: readonly StageValue[]): StagePreparedStatement;
}

export interface StageStatement {
  readonly sql: string;
  readonly params?: readonly StageValue[] | undefined;
}

export interface StageDatabase<Statement extends object = StagePreparedStatement> {
  prepare(sql: string): { bind(...values: readonly StageValue[]): Statement };
  batch(statements: readonly Statement[]): Promise<readonly { readonly results?: readonly StageRow[] }[]>;
}

export class StageProductionRefused extends Data.TaggedError("StageProductionRefused")<{
  readonly origin: string;
}> {
  override get message(): string {
    return `Stage SQL is refused for production origin ${this.origin}`;
  }
}

const STAGE_PRODUCTION_ORIGIN = "https://tigerteam.gg";

export class StageStore extends Context.Service<StageStore, {
  readonly runBatch: (
    origin: string,
    statements: readonly StageStatement[],
  ) => Effect.Effect<readonly (readonly StageRow[] | undefined)[], D1Failed>;
}>()("tiger/bot/StageStore") {
  static layer<Statement extends object>(db: StageDatabase<Statement>): Layer.Layer<StageStore> {
    return Layer.succeed(StageStore, StageStore.of({
      runBatch: (origin, statements) => {
        if (origin === STAGE_PRODUCTION_ORIGIN) {
          return Effect.fail(new D1Failed({
            operation: "stage.runBatch",
            cause: new StageProductionRefused({ origin }),
          }));
        }

        return tryD1("stage.runBatch", async () => {
          const results = await db.batch(
            statements.map(item => db.prepare(item.sql).bind(...(item.params ?? []))),
          );

          return results.map(result => result.results);
        });
      },
    }));
  }
}
