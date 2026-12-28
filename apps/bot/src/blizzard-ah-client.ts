import type { AuctionPrice } from "./capabilities/auction.ts";
import { cleanAuctionSnapshots, stageAuctionSnapshot, type AuctionBucket } from "./auction-snapshot.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct, nonNegativeInt, positiveInt } from "@tiger/core/schema";
import { AuctionStore } from "./stores/auction-store.ts";
import { D1Failed } from "./stores/d1.ts";

const TOKEN_URL = "https://oauth.battle.net/token";

const REGIONS = ["us", "eu", "kr", "tw"] as const;

type Region = typeof REGIONS[number];

const ALLOWED_HOSTS: ReadonlySet<string> = new Set(["oauth.battle.net", ...REGIONS.map(region => `${region}.api.blizzard.com`)]);

const MAX_REPLY_BYTES = 24_000_000;

const TIMEOUT_MS = 25_000;

const TOKEN_MARGIN_MS = 60_000;

const HOUR_MS = 3_600_000;

const LEASE_MS = 10 * 60_000;

const RETRY_MS = 10 * 60_000;

const STORAGE_ALERT_MS = 3 * HOUR_MS;

export interface BlizzardAhEnv {
  readonly AH_FILES: AuctionBucket;
  readonly BLIZZARD_CLIENT_ID?: string | undefined;
  readonly BLIZZARD_CLIENT_SECRET?: string | undefined;
  readonly BLIZZARD_REGION?: string | undefined;
  readonly BLIZZARD_FOREVER_RULESET_ID?: string | undefined;
  readonly BLIZZARD_FOREVER_AH_ID?: string | undefined;
}

export interface AhConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly region: Region;
  readonly rulesetId: number;
  readonly auctionHouseId: number | null;
}

function positiveInteger(text: string | undefined): number | null {
  const value = Number(text?.trim());

  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function ahConfig(env: Omit<BlizzardAhEnv, "AH_FILES">): AhConfig | null {
  const clientId = env.BLIZZARD_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.BLIZZARD_CLIENT_SECRET?.trim() ?? "";

  if (clientId === "" || clientSecret === "") return null;
  const region = REGIONS.find(name => name === env.BLIZZARD_REGION?.trim().toLowerCase()) ?? "us";

  return { clientId, clientSecret, region, rulesetId: positiveInteger(env.BLIZZARD_FOREVER_RULESET_ID) ?? 2, auctionHouseId: positiveInteger(env.BLIZZARD_FOREVER_AH_ID) };
}

const auctionRowSchema = Schema.Struct({
  item: Schema.Struct({ id: positiveInt }),
  quantity: positiveInt,
  unit_price: Schema.optional(nonNegativeInt),
  buyout: Schema.optional(nonNegativeInt),
});

const decodeAuctionRow = Schema.decodeUnknownOption(auctionRowSchema);

export type AuctionRow = typeof auctionRowSchema.Type;

function unitPrice(row: AuctionRow): number | null {
  const price = row.unit_price !== undefined && row.unit_price > 0 ? row.unit_price : row.buyout !== undefined && row.buyout > 0 ? Math.floor(row.buyout / row.quantity) : 0;

  return price > 0 ? price : null;
}

export function aggregateAuctions(rows: readonly AuctionRow[], kind: AuctionPrice["kind"]): Map<number, AuctionPrice> {
  const byItem = new Map<number, { price: number; quantity: number }[]>();

  for (const row of rows) {
    const price = unitPrice(row);

    if (price === null) continue;
    const list = byItem.get(row.item.id);

    if (list === undefined) byItem.set(row.item.id, [{ price, quantity: row.quantity }]);
    else list.push({ price, quantity: row.quantity });
  }

  const result = new Map<number, AuctionPrice>();

  for (const [itemId, list] of byItem) {
    list.sort((a, b) => a.price - b.price);
    const quantity = list.reduce((sum, entry) => sum + entry.quantity, 0);
    let seen = 0;
    let medianPrice = list[0]?.price ?? 0;

    for (const entry of list) {
      seen += entry.quantity;
      medianPrice = entry.price;

      if (seen * 2 >= quantity) break;
    }

    result.set(itemId, { kind, minPrice: list[0]?.price ?? 0, medianPrice, quantity, listings: list.length });
  }

  return result;
}

class AhFailure extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Auction house sync failed: ${code}.`);
    this.code = code;
  }
}

const decodeToken = Schema.decodeUnknownOption(Schema.Struct({ access_token: Schema.String.check(Schema.isMinLength(1)), expires_in: Schema.Finite.check(Schema.isGreaterThan(0)) }));

interface GrantedToken {
  readonly token: string;
  readonly expiresAt: number;
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();

  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;

  for (;;) {
    let part: ReadableStreamReadResult<Uint8Array>;

    try {
      part = await reader.read();
    } catch {
      throw new AhFailure("network");
    }

    if (part.done) break;
    bytes += part.value.byteLength;

    if (bytes > MAX_REPLY_BYTES) {
      await reader.cancel();
      throw new AhFailure("reply_too_large");
    }

    text += decoder.decode(part.value, { stream: true });
  }

  return text + decoder.decode();
}

async function send(transport: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  if (!ALLOWED_HOSTS.has(new URL(url).host)) throw new AhFailure("host_not_allowed");

  let response: Response;

  try {
    response = await transport(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new AhFailure("network");
  }

  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
    await response.body?.cancel().catch(() => undefined);
    throw new AhFailure("redirect");
  }

  return response;
}

async function tokenFor(config: AhConfig, transport: typeof fetch, now: number, fresh: boolean, granted: Map<string, GrantedToken>): Promise<string> {
  const current = granted.get(config.clientId);

  if (!fresh && current !== undefined && current.expiresAt > now) return current.token;

  const response = await send(transport, TOKEN_URL, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: "grant_type=client_credentials",
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const denied = response.status === 400 || response.status === 401 || response.status === 403;
    throw new AhFailure(denied ? "access_denied" : "token_failed");
  }

  const text = await readCapped(response);
  const parsed = decodeToken((() => { try { return JSON.parse(text); } catch { return null; } })());

  if (Option.isNone(parsed)) throw new AhFailure("invalid_response");
  granted.set(config.clientId, { token: parsed.value.access_token, expiresAt: now + parsed.value.expires_in * 1_000 - TOKEN_MARGIN_MS });

  return parsed.value.access_token;
}

type Feed<Body> =
  | { readonly status: "not_modified" }
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly body: Body; readonly lastModified: string | null };

async function readFeed<Body>(config: AhConfig, transport: typeof fetch, clock: () => number, path: string, lastModified: string | null, decode: (value: Schema.Json) => Option.Option<Body>, granted: Map<string, GrantedToken>, missingIsOk = false): Promise<Feed<Body>> {
  const url = `https://${config.region}.api.blizzard.com${path}?namespace=dynamic-forever-${config.region}&locale=en_US`;

  for (let attempt = 0; ; attempt++) {
    const token = await tokenFor(config, transport, clock(), attempt > 0, granted);
    const headers = new Headers({ authorization: `Bearer ${token}`, accept: "application/json", "accept-encoding": "gzip" });

    if (lastModified !== null) headers.set("if-modified-since", lastModified);
    const response = await send(transport, url, { method: "GET", headers });

    if (response.status === 401 && attempt === 0) {
      await response.body?.cancel().catch(() => undefined);
      continue;
    }

    if (response.status === 304) {
      await response.body?.cancel().catch(() => undefined);

      return { status: "not_modified" };
    }

    if (response.status === 404 && missingIsOk) {
      await response.body?.cancel().catch(() => undefined);

      return { status: "missing" };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new AhFailure(response.status === 401 || response.status === 403 ? "access_denied" : `http_${response.status < 500 ? "4xx" : "5xx"}`);
    }

    const text = await readCapped(response);
    const body = decode((() => { try { return JSON.parse(text); } catch { return null; } })());

    if (Option.isNone(body)) throw new AhFailure("invalid_response");

    return { status: "ok", body: body.value, lastModified: response.headers.get("last-modified") };
  }
}

const auctionsBodySchema = Schema.Struct({ auctions: Schema.Array(Schema.Unknown).pipe(Schema.withDecodingDefault(Effect.sync(() => []))) });

const decodeAuctionsBody = Schema.decodeUnknownOption(auctionsBodySchema);

function parseRows(body: typeof auctionsBodySchema.Type): AuctionRow[] {
  const rows: AuctionRow[] = [];

  for (const raw of body.auctions) {
    const row = decodeAuctionRow(raw);

    if (Option.isSome(row)) rows.push(row.value);
  }

  return rows;
}

const indexSchema = looseStruct({
  auctions: Schema.optional(Schema.Array(looseStruct({ id: positiveInt }))),
  auction_houses: Schema.optional(Schema.Array(looseStruct({ id: positiveInt }))),
});

const decodeIndex = Schema.decodeUnknownOption(indexSchema);

function hordeHouseId(body: typeof indexSchema.Type): number | null {
  const houses = [...body.auctions ?? [], ...body.auction_houses ?? []];

  return houses.find(house => /horde/iu.test(JSON.stringify(house)))?.id ?? null;
}

type SyncError = D1Failed | AhFailure;

const tryFeed = <A>(run: () => Promise<A>): Effect.Effect<A, SyncError> =>
  Effect.tryPromise({
    try: run,
    catch: cause => cause instanceof AhFailure ? cause : new D1Failed({ operation: "auction-house.sync", cause }),
  });

export function runAuctionHouseSync(
  env: BlizzardAhEnv,
  now: string,
  transport: typeof fetch = fetch,
  clock: () => number = Date.now,
): Effect.Effect<void, D1Failed, AuctionStore> {
  const config = ahConfig(env);

  if (config === null) return Effect.void;
  const tokens = new Map<string, GrantedToken>();
  const bucket = env.AH_FILES;
  const slot = Math.floor(Date.parse(now) / HOUR_MS);
  const nowMs = clock();
  const token = crypto.randomUUID();

  return Effect.gen(function* () {
    const store = yield* AuctionStore;
    const claimed = yield* store.claimSyncLease({ token, leaseUntil: nowMs + LEASE_MS, slot, nowMs });

    if (!claimed) return;

    const sync: Effect.Effect<void, SyncError> = Effect.gen(function* () {
      const state = yield* store.readSyncState();

      if (state === null) return yield* Effect.fail<SyncError>(new AhFailure("no_state"));
      const base = `/data/wow/ruleset/${config.rulesetId}/auctions`;
      let houseId = config.auctionHouseId ?? (state.ruleset_id === config.rulesetId ? state.auction_house_id : null);

      if (houseId === null) {
        const index = yield* tryFeed(() => readFeed(config, transport, clock, `${base}/index`, null, decodeIndex, tokens));
        houseId = index.status === "ok" ? hordeHouseId(index.body) : null;

        if (houseId === null) return yield* Effect.fail<SyncError>(new AhFailure("no_horde_house"));
      }

      const sameHouse = state.ruleset_id === config.rulesetId && state.auction_house_id === houseId;
      const useValidators = state.snapshot_version !== null && sameHouse;

      const items = yield* tryFeed(() => readFeed(config, transport, clock, `${base}/${houseId}`, useValidators ? state.auctions_last_modified : null, decodeAuctionsBody, tokens));
      const commodities = yield* tryFeed(() => readFeed(config, transport, clock, `${base}/${houseId}/commodities`, useValidators ? state.commodities_last_modified : null, decodeAuctionsBody, tokens, true));

      const fresh = new Set<AuctionPrice["kind"]>();
      const prices = new Map<number, AuctionPrice>();

      if (items.status !== "not_modified") {
        fresh.add("item");

        if (items.status === "ok") for (const [id, price] of aggregateAuctions(parseRows(items.body), "item")) prices.set(id, price);
      }

      if (commodities.status !== "not_modified") {
        fresh.add("commodity");

        if (commodities.status === "ok") for (const [id, price] of aggregateAuctions(parseRows(commodities.body), "commodity")) prices.set(id, price);
      }

      const version = yield* Effect.tryPromise<string, SyncError>({
        try: async () => {
          await cleanAuctionSnapshots(bucket, state.snapshot_version, now);

          return await stageAuctionSnapshot(bucket, state.snapshot_version, token, now, fresh, prices);
        },
        catch: () => {
          const syncedAt = state.last_synced_at === null ? Number.NaN : Date.parse(state.last_synced_at);

          if (!(Date.parse(now) - syncedAt < STORAGE_ALERT_MS)) {
            return new D1Failed({ operation: "auction-house.storage", cause: new Error("Auction house storage failed for 3 hours") });
          }

          return new AhFailure("storage");
        },
      });

      const published = yield* store.publishSyncSnapshot({
        version,
        slot,
        now,
        rulesetId: config.rulesetId,
        auctionHouseId: houseId,
        auctionsLastModified: items.status === "ok" ? items.lastModified : useValidators && items.status === "not_modified" ? state.auctions_last_modified : null,
        commoditiesLastModified: commodities.status === "ok" ? commodities.lastModified : useValidators && commodities.status === "not_modified" ? state.commodities_last_modified : null,
        token,
      });

      if (!published) console.warn(JSON.stringify({ event: "auction_house_sync", outcome: "lease_lost" }));
    });

    yield* sync.pipe(
      Effect.catch(error =>
        Effect.gen(function* () {
          yield* store.releaseSyncLease(nowMs + RETRY_MS, token);

          if (error instanceof AhFailure) {
            console.warn(JSON.stringify({ event: "auction_house_sync", outcome: "failed", failure: error.code }));

            return;
          }

          return yield* Effect.fail(error);
        }),
      ),
    );
  });
}
