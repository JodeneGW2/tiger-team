import { assert, choice, test } from "@anomaly/tear/mbt";
import { cloudflare } from "@anomaly/tear-cloudflare";
import * as Schema from "effect/Schema";

const worker = cloudflare({ wrangler: new URL("wrangler.toml", import.meta.url) });

const members = ["alice", "bea", "cleo"];

const roster = Schema.Struct({
  attendees: Schema.Array(Schema.Struct({
    memberId: Schema.String,
    sequence: Schema.Finite,
    status: Schema.Literals(["confirmed", "waiting"]),
  })),
  version: Schema.Finite,
});

const action = Schema.Struct({
  body: Schema.Array(Schema.Struct({ member: Schema.String, choice: Schema.NullOr(Schema.Literal("tank")) })),
});

const result = Schema.Struct({
  status: Schema.Literal(200),
  body: Schema.Struct({ changes: Schema.Tuple([Schema.Struct({ event: roster }), Schema.Struct({ event: roster })]), saved: roster }),
});

export default test({
  id: "raid-signup-order",
  maxSteps: 8,
  hosts: { worker },
  links: { worker: ["do:SignupObject/*"] },
  choices() {
    const actions = members.flatMap(member => [{ member, choice: "tank" }, { member, choice: null }]);

    return actions.flatMap(left => actions.map(right => choice({
      worker: { method: "POST", path: "/signup", body: [left, right] },
    })));
  },
  reply(_world, sent, value) {
    const { body } = Schema.decodeUnknownSync(result)(value);
    const { attendees, version } = body.saved;
    const [first, second] = body.changes;
    const newest = first.event.version > second.event.version ? first.event : second.event;
    const oldest = attendees.toSorted((left, right) => left.sequence - right.sequence)[0];
    const confirmed = attendees.filter(attendee => attendee.status === "confirmed");

    assert(version === newest.version, "latest-signup-is-saved");
    const requests = Schema.decodeUnknownSync(action)(sent.action).body;

    for (const request of requests) {
      if (requests.some(other => other.member === request.member && other.choice !== request.choice)) continue;
      assert(attendees.some(attendee => attendee.memberId === request.member) === (request.choice !== null), "signup-or-withdrawal-is-saved");
    }

    assert(new Set(attendees.map(attendee => attendee.memberId)).size === attendees.length, "one-signup-per-member");
    assert(confirmed.length === Math.min(attendees.length, 1), "one-confirmed-seat");
    assert(confirmed[0]?.memberId === oldest?.memberId, "first-in-line-gets-seat");
  },
});
