import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PublicRoster } from "@tiger/core/public-roster";
import { publicFeeds, type PublicLoot, type PublicPrized, type PublicProgress } from "@tiger/core/public-feeds";
import rosterFallbackJson from "../data/roster.json" with { type: "json" };
import progressFallbackJson from "../data/progress.json" with { type: "json" };
import lootFallbackJson from "../data/loot.json" with { type: "json" };
import prizedFallbackJson from "../data/prized.json" with { type: "json" };

export type PublicDataSource = "live" | "fallback";

export interface PublicDataResult<T> {
  readonly data: T;
  readonly source: PublicDataSource;
  readonly release?: string | null;
}

export interface LoadedPublicData {
  readonly roster: PublicDataResult<PublicRoster>;
  readonly progress: PublicDataResult<PublicProgress>;
  readonly loot: PublicDataResult<PublicLoot>;
  readonly prized: PublicDataResult<PublicPrized>;
}

const PUBLIC_FETCH_TIMEOUT_MS = 5_000;

const RELEASE_HEADER = "X-Release-Id";

const rosterFallback = Schema.decodeUnknownSync(publicFeeds.roster.schema)(rosterFallbackJson);

const progressFallback = Schema.decodeUnknownSync(publicFeeds.progress.schema)(progressFallbackJson);

const lootFallback = Schema.decodeUnknownSync(publicFeeds.loot.schema)(lootFallbackJson);

const prizedFallback = Schema.decodeUnknownSync(publicFeeds.prized.schema)(prizedFallbackJson);

const endpointUrl = (baseUrl: string, path: string): URL | null => {
  try {
    const url = new URL(path, baseUrl);

    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
};

async function fetchPublic<T>(
  baseUrl: string | undefined,
  path: string,
  schema: Schema.Decoder<T>,
  fallback: T,
): Promise<PublicDataResult<T>> {
  function useFallback(reason: string): PublicDataResult<T> {
    console.warn("[public-data] Using fallback state", { endpoint: path, reason });

    return { data: fallback, source: "fallback" };
  }

  const configuredBaseUrl = baseUrl?.trim();

  if (configuredBaseUrl === undefined || configuredBaseUrl.length === 0) {
    return useFallback("missing-worker-url");
  }

  const url = endpointUrl(configuredBaseUrl, path);

  if (url === null) {
    return useFallback("invalid-worker-url");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PUBLIC_FETCH_TIMEOUT_MS);

  try {
    let response: Response;

    try {
      response = await fetch(url, {
        headers: { Accept: "application/json" },
        method: "GET",
        signal: controller.signal,
      });
    } catch {
      return useFallback(controller.signal.aborted ? "timeout" : "network");
    }

    if (!response.ok) {
      return useFallback("http-error");
    }

    let payload: unknown;

    try {
      payload = JSON.parse(await response.text());
    } catch {
      return useFallback(controller.signal.aborted ? "timeout" : "invalid-json");
    }

    const parsed = Schema.decodeUnknownOption(schema)(payload);

    if (Option.isNone(parsed)) {
      return useFallback("invalid-shape");
    }

    return { data: parsed.value, source: "live", release: response.headers.get(RELEASE_HEADER) };
  } finally {
    clearTimeout(timeout);
  }
}

const LIVE_WORKER_URL = "https://tigerteam.gg";

export interface BuildWait {
  readonly totalMs: number;
  readonly firstDelayMs: number;
  readonly maxDelayMs: number;
}

const DEFAULT_BUILD_WAIT: BuildWait = { totalMs: 180_000, firstDelayMs: 2_000, maxDelayMs: 20_000 };

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function fetchRelease<T>(
  baseUrl: string,
  path: string,
  schema: Schema.Decoder<T>,
  fallback: T,
  expected: string,
  wait: BuildWait,
): Promise<PublicDataResult<T>> {
  const deadline = Date.now() + wait.totalMs;
  const seen: string[] = [];
  let delay = wait.firstDelayMs;

  for (;;) {
    const result = await fetchPublic(baseUrl, path, schema, fallback);

    if (result.source === "live" && result.release === expected) return result;

    const label = result.source === "live" ? (result.release ?? "(no header)") : "(fallback)";

    if (seen.at(-1) !== label) seen.push(label);

    if (Date.now() + delay >= deadline) {
      throw new Error(`The site build needs ${path} from release ${expected} at ${baseUrl}, but it saw ${seen.join(", ")} for ${Math.round(wait.totalMs / 1_000)} seconds.`);
    }

    await sleep(delay);
    delay = Math.min(delay * 2, wait.maxDelayMs);
  }
}

export async function loadPublicData(wait: BuildWait = DEFAULT_BUILD_WAIT): Promise<LoadedPublicData> {
  const workerUrl = process.env.PUBLIC_WORKER_URL ?? LIVE_WORKER_URL;

  const expected = process.env.PUBLIC_DATA_REQUIRE_LIVE === "1" ? process.env.PUBLIC_EXPECTED_RELEASE?.trim() ?? "" : null;

  if (expected === "") {
    throw new Error("PUBLIC_DATA_REQUIRE_LIVE=1 needs PUBLIC_EXPECTED_RELEASE, the release ID of the deploy.");
  }

  const load = <T>(path: string, schema: Schema.Decoder<T>, fallback: T) =>
    expected === null ? fetchPublic(workerUrl, path, schema, fallback) : fetchRelease(workerUrl, path, schema, fallback, expected, wait);

  const [roster, progress, loot, prized] = await Promise.all([
    load(publicFeeds.roster.path, publicFeeds.roster.schema, rosterFallback),
    load(publicFeeds.progress.path, publicFeeds.progress.schema, progressFallback),
    load(publicFeeds.loot.path, publicFeeds.loot.schema, lootFallback),
    load(publicFeeds.prized.path, publicFeeds.prized.schema, prizedFallback),
  ]);

  return { roster, progress, loot, prized };
}
