import { NotificationWebhook, NotificationWebhookProvider } from "@alchemy.run/cloudflare/Alerting";
import * as Provider from "alchemy/Provider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";

class IssueAlertWebhookError extends Data.TaggedError("IssueAlertWebhookError")<{ readonly message: string }> {}

export const issueAlertWebhookProvider = Provider.effect(NotificationWebhook, Effect.map(NotificationWebhook.Provider, provider => ({
  ...provider,
  reconcile: Effect.fn(function* (input) {
    const { id, news, olds, output } = input;

    if (id !== "IssueAlertWebhook") return yield* provider.reconcile(input);

    if (!output?.webhookId || !olds || !provider.read) {
      return yield* new IssueAlertWebhookError({ message: "Issue alert webhook needs its existing destination and release state." });
    }

    if (news.url !== olds.url || !Equal.equals(news.secret, olds.secret)) {
      return yield* new IssueAlertWebhookError({ message: "Use a separate Cloudflare change to replace the issue alert webhook URL or secret." });
    }

    const observed = yield* provider.read({ ...input, olds });

    if (observed?.webhookId !== output.webhookId || observed.accountId !== output.accountId || observed.name !== news.name) {
      return yield* new IssueAlertWebhookError({ message: "The issue alert webhook identity or name differs from the release configuration." });
    }

    if (observed.url !== news.url) {
      return yield* new IssueAlertWebhookError({ message: "The issue alert webhook URL differs from the release configuration." });
    }

    return observed;
  }),
}))).pipe(Layer.provide(NotificationWebhookProvider()));
