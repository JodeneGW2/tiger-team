import type { D1Database } from "@tiger/core/d1-types";
import { openFixture } from "../core/addon-fixture.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { countD1, type CountingD1 } from "../../../../packages/core/test/data-test-adapter.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";

export type Fixture = Awaited<ReturnType<typeof openFixture>>;

export class AddonTestContext extends Context.Service<AddonTestContext, {
  readonly fixture: Fixture;
  readonly counted: CountingD1;
  readonly raw: D1Database;
}>()("tiger/bot/test/AddonTestContext") {
  static readonly layer = Layer.effect(
    AddonTestContext,
    Effect.acquireRelease(
      Effect.promise(async () => {
        let counted: CountingD1 | undefined;
        let raw: D1Database | undefined;

        const fixture = await openFixture({
          db: base => {
            raw = base;
            counted = countD1(base);

            return counted;
          },
        });

        if (counted === undefined || raw === undefined) {
          fixture.database.close();
          throw new Error("Expected openFixture to initialize counting D1.");
        }

        return AddonTestContext.of({ fixture, counted, raw });
      }),
      ({ fixture }) => Effect.sync(() => { fixture.database.close(); }),
    ),
  );
}

export const TestStoresLayer = Layer.unwrap(
  Effect.map(AddonTestContext, ({ counted }) => botStoresLayer({ DB: counted })),
).pipe(Layer.provideMerge(AddonTestContext.layer));
