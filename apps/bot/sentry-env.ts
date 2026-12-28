import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { runtimeConfig } from "./runtime-config.ts";

export function sentryEnv(dsnName: "SENTRY_BOT_DSN" | "SENTRY_AGENT_DSN", stage: string, release: string) {
  return Effect.gen(function* () {
    const { dev } = yield* AlchemyContext;
    const dsn = yield* Config.option(Config.Redacted(dsnName));
    const present = Option.filter(dsn, value => Redacted.value(value) !== "");

    const settings = { SENTRY_ENVIRONMENT: stage === "prod" ? "production" : dev ? "local" : "test", SENTRY_RELEASE: release };

    if (Option.isNone(present) || (stage !== "prod" && !dev)) return settings;
    const enabled = { ...settings, SENTRY_DSN: present.value };

    if (stage !== "prod" || dsnName !== "SENTRY_BOT_DSN" || !runtimeConfig().switches.incidentFixer) return enabled;
    const signingKey = yield* Config.option(Config.Redacted("SENTRY_WEBHOOK_SECRET"));

    if (Option.isNone(signingKey) || !Redacted.value(signingKey.value)) return enabled;

    return { ...enabled, SENTRY_WEBHOOK_SECRET: signingKey.value, SENTRY_INCIDENTS_ENABLED: "true" };
  });
}
