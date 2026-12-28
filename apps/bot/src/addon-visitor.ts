import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import { mayInstallMember, maySyncMember } from "./domain/addon-sync.ts";
import { eventSession, type EventAccessEnv } from "./events-access.ts";
import type { AddonSyncStore } from "./stores/addon-sync-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { EventAccessStore } from "./stores/event-access-store.ts";

export type Audience = "officer" | "member";

export type Visitor =
  | { readonly kind: "allowed"; readonly memberId: string; readonly session: string }
  | { readonly kind: "signed_out" }
  | { readonly kind: "denied" }
  | { readonly kind: "failed"; readonly response: Response };

export function addonVisitor(request: Request, env: EventAccessEnv, transport: DiscordFetch, now: string, audience: Audience, cookie: string): Effect.Effect<Visitor, D1Failed, EventAccessStore | AddonSyncStore> {
  return Effect.gen(function* () {
    const session = yield* eventSession(request, env, transport, now);

    if (session instanceof Response) {
      if (session.status === 401) return { kind: "signed_out" };

      return session.status === 403 ? { kind: "denied" } : { kind: "failed", response: session };
    }

    const allowed = audience === "officer" ? session.actor.canManage && (yield* maySyncMember(session.actor.memberId)) : yield* mayInstallMember(session.actor.memberId);

    return allowed ? { kind: "allowed", memberId: session.actor.memberId, session: cookie } : { kind: "denied" };
  });
}
