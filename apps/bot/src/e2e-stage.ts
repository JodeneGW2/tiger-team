import { publicFeeds } from "@tiger/core/public-feeds";
import { sameSecret } from "./same-secret.ts";
import { failureCode } from "./background-failures.ts";
import { ISO_DATETIME_UTC_PATTERN } from "./domain/date-patterns.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { TelemetryService } from "@tiger/core/telemetry";
import { DISCORD_API } from "@tiger/core/discord";
import { publicCacheKey } from "./public-cache.ts";
import type { StageDatabase, StagePreparedStatement, StageRow, StageStatement } from "./stores/stage-store.ts";

const decodeScheduledBody = Schema.decodeUnknownSync(Schema.Struct({ time: Schema.String.check(Schema.isPattern(ISO_DATETIME_UTC_PATTERN)) }));

const decodeQueueBody = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^(?:e2e-queue:[\w-]{1,64}|bot-run:\d{17,20})$/u)) }), strictFields);

const decodeSqlBody = Schema.decodeUnknownSync(Schema.Struct({
  statements: Schema.Array(Schema.Struct({ sql: Schema.String, params: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null]))) })),
}));

const DISCORD_API_PREFIX = `${DISCORD_API}/`;

export const PRODUCTION_ORIGIN = "https://tigerteam.gg";

interface ServiceBinding {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface E2eStageEnv<Statement extends object = StagePreparedStatement> {
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly DISCORD_FAKE?: ServiceBinding;
  readonly E2E_KEY?: string;
  readonly RELEASE_ID?: string;
  readonly DB: StageDatabase<Statement>;
  readonly JOBS?: { send(body: { readonly id: string }): Promise<void> };
}

declare const caches: { default: { delete(request: Request): Promise<boolean> } };

export interface ScheduledWorker<Env> {
  scheduled(controller: { readonly scheduledTime: number }, env: Env, report: TelemetryService): Promise<void>;
}

function requestUrl(input: RequestInfo | URL): string {
  if (input instanceof Request) return input.url;

  return input instanceof URL ? input.href : input;
}

export function routeDiscordToFake(env: Partial<E2eStageEnv>): void {
  const fake = env.DISCORD_FAKE;

  if (fake === undefined || env.PUBLIC_SITE_ORIGIN === PRODUCTION_ORIGIN) return;
  const real = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const url = requestUrl(input);

    if (url.startsWith(DISCORD_API_PREFIX)) {
      return input instanceof Request ? fake.fetch(input, init) : fake.fetch(url, init);
    }

    const { PATCHBOT_SOURCES } = await import("./patchbot-feed.ts");

    for (const { key: source, url: sourceUrl } of PATCHBOT_SOURCES) {
      if (url === sourceUrl) return fake.fetch(`https://fake.test/__patchbot-feed${source === "wowhead" ? "" : `/${source}`}`, init);
    }

    return real(input, init);
  };
}

const SLOW_STEP_MS = 1_000;

function authorized(request: Request, key: string): boolean {
  return sameSecret(request.headers.get("Authorization") ?? "", `Bearer ${key}`);
}

async function runStageBatch<Statement extends object>(
  db: StageDatabase<Statement>,
  origin: string,
  statements: readonly StageStatement[],
): Promise<readonly (readonly StageRow[] | undefined)[]> {
  const [Effect, { enterStores }, { StageStore }] = await Promise.all([
    import("effect/Effect"),
    import("./stores/d1.ts"),
    import("./stores/stage-store.ts"),
  ]);

  return enterStores(() => StageStore.layer(db), undefined, run =>
    run(Effect.flatMap(StageStore, store => store.runBatch(origin, statements))),
  );
}

export async function e2eRoute<Env extends E2eStageEnv>(request: Request, env: Env, worker: ScheduledWorker<Env>): Promise<Response | null> {
  const path = new URL(request.url).pathname;

  if (!path.startsWith("/__e2e/") || env.E2E_KEY === undefined || env.PUBLIC_SITE_ORIGIN === PRODUCTION_ORIGIN) return null;

  if (request.method !== "POST" || !authorized(request, env.E2E_KEY)) return new Response("Not found", { status: 404 });

  if (path === "/__e2e/scheduled") {
    const { noopTelemetry } = await import("@tiger/core/telemetry");

    const { time } = decodeScheduledBody(await request.json());

    const slow: Record<string, number> = {};

    const telemetry: TelemetryService = {
      ...noopTelemetry,
      step(_area, label, run) {
        const started = Date.now();
        const result = run();

        const record = () => {
          const elapsed = Date.now() - started;

          if (elapsed >= SLOW_STEP_MS) slow[label] = elapsed;
        };

        result.then(record, record);

        return result;
      },
    };

    try { await worker.scheduled({ scheduledTime: Date.parse(time) }, env, telemetry); }
    catch (error) { return Response.json({ error: failureCode(error) }, { status: 500 }); }

    return Response.json({ ok: true, slow });
  }

  if (path === "/__e2e/roster-cache") {
    await caches.default.delete(publicCacheKey(new URL(request.url).origin, publicFeeds.roster.path, env.RELEASE_ID));

    return Response.json({ ok: true });
  }

  if (path === "/__e2e/queue" && env.JOBS) {
    const parsed = decodeQueueBody(await request.json().catch(() => null));

    if (Option.isNone(parsed)) return new Response("Bad request", { status: 400 });
    await env.JOBS.send({ id: parsed.value.id });

    return Response.json({ ok: true });
  }

  if (path === "/__e2e/sql") {
    const { statements } = decodeSqlBody(await request.json());

    const results = await runStageBatch(env.DB, env.PUBLIC_SITE_ORIGIN, statements);

    return Response.json(results);
  }

  return new Response("Not found", { status: 404 });
}
