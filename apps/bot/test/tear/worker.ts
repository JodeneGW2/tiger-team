import type { D1Database } from "@tiger/core/d1-types";
import * as Schema from "effect/Schema";
import { decodeEventInput } from "../../src/events-domain.ts";
import { EventStore, type EventSql } from "../../src/events-store.ts";
import { raceLootRefresh } from "./loot-refresh.ts";

const signupRequest = Schema.Struct({ member: Schema.Literals(["alice", "bea", "cleo"]), choice: Schema.NullOr(Schema.Literal("tank")) });

type SignupRequest = typeof signupRequest.Type;

const decodeSignupPair = Schema.decodeUnknownSync(Schema.Array(signupRequest).check(Schema.isMinLength(2), Schema.isMaxLength(2)));

const eventId = "abcd0123456789ab";

const event = decodeEventInput({
  kind: "raid",
  optional: true,
  title: "Raid signup",
  description: "",
  startsAt: "2026-11-04T02:00:00Z",
  endsAt: "2026-11-04T04:00:00Z",
  timeZone: "America/Chicago",
  channelId: "300000000000000001",
  status: "published",
  capacity: 10,
  options: [
    { id: "tank", label: "Tank", capacity: 1 },
    { id: "healer", label: "Healer", capacity: 1 },
    { id: "dps", label: "DPS", capacity: 8 },
  ],
  reminderMinutes: [],
  repeat: null,
});

const now = "2026-11-02T18:00:00.000Z";

export class SignupObject {
  private readonly store: EventStore;

  constructor(state: { storage: { sql: EventSql } }) {
    this.store = new EventStore(state.storage.sql);
    this.store.create(eventId, event, "officer", now);
  }

  signup(input: SignupRequest) {
    return this.store.signup(input.member, input.member, input.choice, now);
  }

  read() {
    return this.store.read();
  }
}

interface Env {
  DB: D1Database;
  EVENT: { getByName(name: string): Pick<SignupObject, "signup" | "read"> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === "/loot-refresh") {
      return Response.json(await raceLootRefresh(env.DB, await request.json()));
    }

    const actions = decodeSignupPair(await request.json());
    const signup = env.EVENT.getByName(eventId);
    const changes = await Promise.all(actions.map(action => signup.signup(action)));
    const saved = await signup.read();

    return Response.json({ changes, saved });
  },
};
