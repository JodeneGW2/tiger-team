import { sha256Hex } from "@tiger/core/crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { LEDGERS } from "@tiger/core/quartermaster";
import { bearer, etagMatches, limited, refusal } from "./addon-http.ts";
import { escapeWowText } from "./addon-strategies.ts";
import { reportDefect } from "./background-failures.ts";
import {
  authenticateAddonDevice,
  authenticateAddonUpdateKey,
  countAddonAddress,
  countAddonMember,
} from "./domain/addon-sync.ts";
import {
  currentSeason,
  ledgerStandings,
  prizedItemCount,
  seasonAwardCount,
  seasonAwards,
} from "./domain/quartermaster.ts";
import type { SeasonAward, StandingRow } from "./stores/quartermaster-store.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { QuartermasterStore } from "./stores/quartermaster-store.ts";

const SCHEMA_VERSION = 1;

export const LEDGER_AWARDS = 500;

const sha256 = (text: string): Effect.Effect<string, D1Failed> =>
  Effect.tryPromise({ try: () => sha256Hex(text), catch: cause => new D1Failed({ operation: "addon-ledger.sha256Hex", cause }) });

function row(entry: StandingRow) {
  return {
    member_id: entry.memberId,
    position: entry.position,
    name: escapeWowText(entry.name),
    class: entry.class,
    display_name: escapeWowText(entry.displayName),
    credit: entry.credit,
    credit_dec: entry.creditDecimal,
    turn: entry.turn,
    wins: entry.wins,
    qualified: entry.qualified,
    new: entry.isNew,
  };
}

function award(entry: SeasonAward) {
  return {
    id: entry.id,
    at: Math.floor(Date.parse(entry.at) / 1_000),
    raid: escapeWowText(entry.raid),
    boss: escapeWowText(entry.boss),
    item_id: entry.itemId,
    item_name: escapeWowText(entry.itemName),
    quality: entry.quality,
    winner_id: entry.winnerId,
    winner: escapeWowText(entry.winner),
    winner_class: entry.winnerClass,
    kind: entry.kind,
    ledger: entry.ledger,
    group: entry.group,
    n: entry.claimantCount,
    change: entry.change,
    change_dec: entry.changeDecimal,
    reason: escapeWowText(entry.reason),
    claimants: entry.claimants.map(claimant => ({
      member_id: claimant.memberId,
      name: escapeWowText(claimant.name),
      claim: claimant.claim,
      in_group: claimant.inGroup,
      credit_before: claimant.creditBefore,
      turn_before: claimant.turnBefore,
      reason: escapeWowText(claimant.reason),
    })),
  };
}

export function buildLedgerReply(memberId: string, now: string) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      const season = yield* currentSeason();
      const standings = yield* ledgerStandings(undefined, now);
      const awards = yield* seasonAwards({ limit: LEDGER_AWARDS });
      const prizedItems = yield* prizedItemCount();
      const awardsTotal = yield* seasonAwardCount();

      const content = {
        schema: SCHEMA_VERSION,
        you: memberId,
        season: season === null ? null : { name: escapeWowText(season.name) },
        prized_items: prizedItems,
        ledgers: Object.fromEntries(LEDGERS.map(ledger => [ledger, standings[ledger].map(row)])),
        awards: awards.map(award),
        awards_total: awardsTotal,
      };

      const after = yield* currentSeason();

      if (after?.id === season?.id && after?.ledger_revision === season?.ledger_revision) {
        const digest = yield* sha256(JSON.stringify(content));

        return { revision: `l1-${digest}`, generated_at: Math.floor(Date.parse(now) / 1_000), ...content };
      }
    }

    return yield* Effect.fail(new D1Failed({ operation: "addon-ledger.buildLedgerReply", cause: new Error("The season kept changing while the ledger was read.") }));
  });
}

function credentialMember(request: Request, now: string): Effect.Effect<string | null, D1Failed, AddonSyncStore> {
  const key = bearer(request);

  if (key === null) return Effect.succeed(null);

  return Effect.gen(function* () {
    const member = yield* authenticateAddonUpdateKey(key, now);

    if (member !== null) return member.memberId;
    const device = yield* authenticateAddonDevice(key);

    return device.outcome === "ok" ? device.device.memberId : null;
  });
}

export function handleLedgerRequest(request: Request, now: string): Effect.Effect<Response, never, AddonSyncStore | QuartermasterStore> {
  return Effect.gen(function* () {
    const addressRetry = yield* countAddonAddress("ledger", request.headers.get("CF-Connecting-IP") ?? "unknown", now);

    if (addressRetry !== null) return limited(addressRetry);
    const memberId = yield* credentialMember(request, now);

    if (memberId === null) return refusal("unauthorized", 401);
    const memberRetry = yield* countAddonMember("ledger", memberId, now);

    if (memberRetry !== null) return limited(memberRetry);
    const body = yield* buildLedgerReply(memberId, now);
    const etag = `"${body.revision}"`;
    const headers = { ETag: etag, "Cache-Control": "private, no-cache", "X-Robots-Tag": "noindex, nofollow" };

    if (etagMatches(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });

    return Response.json(body, { headers });
  }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("addon_ledger_request", cause), () =>
    refusal("retryable", 503),
  )));
}
