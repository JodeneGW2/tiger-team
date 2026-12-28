import type { TestContext } from "node:test";

const realSetTimeout = globalThis.setTimeout;

export function fakeClock(t: TestContext, stepMs = 100) {
  let monotonicNanos = process.hrtime.bigint();
  t.mock.method(process.hrtime, "bigint", () => monotonicNanos);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });

  return {
    async run<T>(work: () => Promise<T>): Promise<T> {
      const box = { done: false };
      const result = work().finally(() => { box.done = true; });
      result.catch(() => undefined);

      while (!box.done) {
        await new Promise<void>(resolve => realSetTimeout(resolve, 1));

        if (!box.done) {
          monotonicNanos += BigInt(stepMs) * 1_000_000n;
          t.mock.timers.tick(stepMs);
        }
      }

      return result;
    },
  };
}
