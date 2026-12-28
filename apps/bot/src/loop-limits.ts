import * as Effect from "effect/Effect";

export const PRELOAD_MS = 10_000;

export const withinEffect = <A, E, R>(work: Effect.Effect<A, E, R>, deadline: number, late: () => A): Effect.Effect<A, E, R> =>
  Effect.timeoutOrElse(work, { duration: Math.max(0, deadline - Date.now()), orElse: () => Effect.sync(late) });

export const LINK_READ_MS = 25_000;

export const LINK_GOTO_MS = 20_000;

export const FORUM_TOPIC_MS = 8_000;

export const PAGE_SCREEN_MS = 10_000;

export const IMAGE_FETCH_MS = 12_000;

export const IMAGE_JUDGE_MS = 20_000;

export const IMAGE_LOOK_MS = 25_000;

export const GIF_STEP_MS = 12_000;
