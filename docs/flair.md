# GIF providers and keys

The `post_gif` tool (`apps/bot/src/gif.ts`) adds one GIF link from a search service, Giphy or Klipy. The bot stores and
uploads no media. Set the keys `GIPHY_API_KEY` and `KLIPY_API_KEY` as Worker
secrets (`docs/production-secrets.md`). A missing key for the chosen provider means no GIF, and the reaction still happens.

- One provider answers each request, picked from a hash of the Discord message id. Results of the two are never mixed, and
  one never replaces the other. A 429 or any error gives no GIF, with no retry.
- **The Klipy key is in the request URL. Never log a request URL.** A failed search logs only the event, the provider and
  the status or error class.
- The beta and testing keys allow 100 calls an hour. The bot's hourly cap is lower than that.
- A second check judges the Klipy stills with `@cf/cloudflare/clef-flash`, and the bot posts no GIF if no still passes or
  the judge fails. Giphy gives GIF files only, so for Giphy the provider's `rating=g` filter is the only check.

## Provider terms: the accepted risk

The terms of both providers forbid server-side use of the API, filtering their results, and mixing providers. This design
does all three. The GM knows this and accepted the risk. If a provider objects or blocks a key, remove that key from the
Worker secrets. The bot then posts reactions only.

The bot role needs Add Reactions and Send Messages where it is mentioned. A missing permission is logged and does not fail
the member's request.
