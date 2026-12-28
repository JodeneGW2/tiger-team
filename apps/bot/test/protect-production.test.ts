import assert from "node:assert/strict";
import { test } from "node:test";
import * as Core from "@alchemy.run/test/Core";
import * as Provider from "alchemy/Provider";
import { ProtectedResource } from "alchemy/RemovalPolicy";
import { Resource } from "alchemy/Resource";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import { protectProduction } from "../protect-production.ts";

type TestResource = Resource<"Test.ProtectedResource", { name: string }, { name: string }>;

const TestResource = Resource<TestResource>("Test.ProtectedResource");

const providers = Provider.succeed(TestResource, {
  diff: ({ news }) => Effect.succeed("name" in news && news.name === "replacement" ? { action: "replace" } : undefined),
  reconcile: ({ news }) => Effect.succeed(news),
  delete: () => Effect.void,
});

const resource = (name: string) => TestResource("Protected", { name }).pipe(protectProduction, Effect.asVoid);

for (const stage of ["prod", "e2e-protection"]) {
  test(`deletion and replacement plans use the removal policy for ${stage}`, async () => {
    const options = { stage, providers, state: inMemoryState() };
    const stack = Core.scratchStack(options, "protection");
    const run = <A>(effect: Core.TestEffect<A>) => Core.run(effect, options);

    await run(stack.deploy(resource("original")));

    if (stage === "prod") {
      for (const [action, plan] of [
        ["delete", stack.plan(Effect.void)],
        ["replace", stack.plan(resource("replacement"))],
      ] as const) {
        const failure = await run(plan.pipe(Effect.flip));

        assert.ok(failure instanceof ProtectedResource);
        assert.deepEqual(failure.resources, [{ fqn: "Protected", action }]);
      }
    } else {
      const deletion = await run(stack.plan(Effect.void));
      const replacement = await run(stack.plan(resource("replacement")));

      assert.equal(deletion.deletions["Protected"]?.action, "delete");
      assert.equal(replacement.resources["Protected"]?.action, "replace");
    }
  });
}
