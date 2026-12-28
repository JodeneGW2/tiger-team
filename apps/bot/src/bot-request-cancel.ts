import * as Effect from "effect/Effect";
import { discordFetchWithRetry, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import { D1Failed } from "./stores/d1.ts";
import { RequestCancelStore } from "./stores/request-cancel-store.ts";

interface CancelEnv {
  readonly DISCORD_BOT_TOKEN: string;
}

export const syncCancelledRequests = (
  env: CancelEnv,
  transport: DiscordFetch,
  id: string | null = null,
): Effect.Effect<void, D1Failed, RequestCancelStore> =>
  Effect.gen(function* () {
    const store = yield* RequestCancelStore;
    const rows = yield* store.listPendingEdits(id);

    for (const row of rows) {
      const targets: string[] = [];

      if (row.reply_id === null) continue;
      targets.push(`${row.channel_id}/messages/${row.reply_id}`);
      const card = yield* store.readAdminCardJob(row.message_id);

      if (card?.result_ref) targets.push(card.result_ref.replace(":", "/messages/"));

      for (const target of targets) {
        const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}/channels/${target}`, {
          method: "PATCH",
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ content: `Request cancelled by <@${row.cancelled_by}>.`, embeds: [], components: [], allowed_mentions: { parse: [] } }),
        }).pipe(Effect.mapError(cause => new D1Failed({ operation: "request-cancel.patch", cause: cause })));

        if (!response.ok && response.status !== 403 && response.status !== 404) {
          return yield* Effect.fail(new D1Failed({
            operation: "request-cancel.patch",
            cause: new Error("The cancellation message could not be saved."),
          }));
        }
      }

      if (card === null || card.result_ref !== null || card.state === "failed") {
        yield* store.markEditDone(row.message_id);
      }
    }
  });

export const cancelBotRequest = (
  env: CancelEnv,
  transport: DiscordFetch,
  id: string,
  actor: string,
  now: string,
): Effect.Effect<string, D1Failed, RequestCancelStore> =>
  Effect.gen(function* () {
    const store = yield* RequestCancelStore;
    const row = yield* store.readRequest(id);
    const gm = yield* store.isActiveGm(actor);

    if (row?.requester_id !== actor && !gm) return "Only the requester or the GM can cancel this.";

    if (row?.state !== "cancelled") {
      const changed = yield* store.cancel(id, actor, now);

      if (!changed) return "That request already started and cannot be cancelled.";
    }

    const synced = yield* syncCancelledRequests(env, transport, id).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );

    return synced ? "Request cancelled." : "Request cancelled. The reply could not be updated. Use Cancel request again to retry the update.";
  });
