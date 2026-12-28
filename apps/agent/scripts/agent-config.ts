import { URL } from "node:url";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";

const nonEmptyString = Schema.String.check(Schema.isMinLength(1));

export const agentConfigSchema = Schema.Struct({
  name: nonEmptyString,
  main: nonEmptyString,
  compatibility_date: nonEmptyString,
  compatibility_flags: Schema.Array(nonEmptyString),
  workers_dev: Schema.Literal(false),
  preview_urls: Schema.Literal(false),
  durable_objects: Schema.Struct({
    bindings: Schema.Array(Schema.Struct({ name: nonEmptyString, class_name: nonEmptyString })),
  }),
  migrations: Schema.Array(Schema.Struct({ tag: nonEmptyString, new_sqlite_classes: Schema.Array(nonEmptyString) })),
  ai: Schema.Struct({ binding: nonEmptyString }),
  vpc_services: Schema.Array(Schema.Struct({ binding: nonEmptyString, service_id: nonEmptyString })),
  vars: Schema.Record(nonEmptyString, Schema.String),
  observability: Schema.Struct({ enabled: Schema.Boolean, logs: Schema.Struct({ invocation_logs: Schema.Boolean }) }),
});

export type AgentConfig = typeof agentConfigSchema.Type;

export const AGENT_CONFIG = {
  name: "tiger-team-pi",
  main: "src/worker.ts",
  compatibility_date: "2026-10-16",
  compatibility_flags: [
    "nodejs_compat",
    "nodejs_compat_do_not_populate_process_env",
  ],
  workers_dev: false,
  preview_urls: false,
  ai: {
    binding: "AI",
  },
  vpc_services: [
    {
      binding: "MODEL_GATEWAY",
      service_id: "01a145a1-c7f3-7923-813d-6331a48a1c7c",
    },
  ],
  durable_objects: {
    bindings: [
      {
        name: "CONVERSATIONS",
        class_name: "TigerConversation",
      },
      {
        name: "BOT_RUNS",
        class_name: "BotRun",
      },
    ],
  },
  migrations: [
    {
      tag: "v1",
      new_sqlite_classes: ["TigerConversation"],
    },
    {
      tag: "v2",
      new_sqlite_classes: ["BotRun"],
    },
  ],
  vars: {
    PI_RELEASE_ID: "",
    MODEL_ID: "claude-sonnet-5-6",
    MODEL_FALLBACK_ID: "@cf/thinkingmachines/inkling-2-small",
    MODEL_FALLBACK_GATEWAY: "default",
    MODEL_FALLBACK_TIMEOUT_MS: "5000",
  },
  observability: {
    enabled: true,
    logs: {
      invocation_logs: false,
    },
  },
} as const satisfies AgentConfig;

Schema.decodeUnknownSync(agentConfigSchema, strictFields)(AGENT_CONFIG);

export const agentBundle = new URL("../.cloudflare/output/v0/workers/default/bundle/", import.meta.url);
