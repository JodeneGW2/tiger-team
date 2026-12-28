import * as Effect from "effect/Effect";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";

export function enqueueGearJob(
  env: { readonly JOBS: { send(input: { readonly id: string }): Promise<void> } },
  jobId: string,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> {
  return tryD1("gear.enqueue", () => env.JOBS.send({ id: jobId })).pipe(
    Effect.andThen(Effect.flatMap(JobsStore, store => store.markCreatedEnqueued(jobId, now))),
  );
}
