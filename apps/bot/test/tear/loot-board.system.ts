import { assert, choice, expect, test } from "@anomaly/tear/mbt";
import { cloudflare } from "@anomaly/tear-cloudflare";
import * as Schema from "effect/Schema";

const worker = cloudflare({ wrangler: new URL("wrangler.toml", import.meta.url) });

const result = Schema.Struct({
  status: Schema.Literal(200),
  body: Schema.Struct({ events: Schema.Array(Schema.String), discordCallsWhileWaiting: Schema.Finite, correctedItemPosted: Schema.Boolean }),
});

export default test({
  id: "loot-board-refresh",
  maxSteps: 1,
  hosts: { worker },
  choices() {
    return ["write", "cron"].flatMap(first => ["write", "write-and-cron"].map(other => choice({
      worker: { method: "POST", path: "/loot-refresh", body: { first, other } },
    })));
  },
  reply(_world, _sent, value) {
    const { body } = Schema.decodeUnknownSync(result)(value);

    expect(body.discordCallsWhileWaiting, "one-refresh-at-a-time").toEqual(0);
    expect(body.events, "refresh-starts-after-write").toEqual(["refresh", "write", "refresh"]);
    assert(body.correctedItemPosted, "corrected-loot-is-posted");
  },
});
