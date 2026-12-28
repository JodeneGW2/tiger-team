import { fileURLToPath, URL } from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import type * as Output from "alchemy/Output";
import type { PiBotService } from "@tiger/core/pi-bot";
import type { AssertAssignable, AssertNoViolations, BindingContractViolations, CheckedOutput } from "../../tools/infra-contract/types.ts";
import { protectProduction } from "../bot/protect-production.ts";
import { stageState } from "../bot/stage-state.ts";
import { sentryEnv } from "../bot/sentry-env.ts";
import { requireTestStage } from "../bot/test-stage.ts";
import { agentBuildId, agentSchemaId } from "./scripts/agent-build-id.ts";
import { AGENT_CONFIG, agentBundle } from "./scripts/agent-config.ts";
import type AgentWorker from "./src/worker.ts";
import type * as AgentModule from "./src/worker.ts";

export function piAgentStack(releaseId: Effect.Effect<string>) {
  return Alchemy.Stack(AGENT_CONFIG.name, {
    providers: Cloudflare.providers(),
    state: stageState,
  }, Effect.gen(function* () {
    const { stage } = yield* Stack;
    const prod = stage === "prod";
    const name = prod ? AGENT_CONFIG.name : `${AGENT_CONFIG.name}-${requireTestStage(stage)}`;
    const release = yield* releaseId;
    const schema = yield* Effect.promise(agentSchemaId);
    const sentry = yield* sentryEnv("SENTRY_AGENT_DSN", stage, release);

    const stageEnv = prod
      ? {
          MODEL_FALLBACK_ID: AGENT_CONFIG.vars.MODEL_FALLBACK_ID,
          MODEL_GATEWAY: Cloudflare.VpcService.VpcService.lookup({ serviceId: AGENT_CONFIG.vpc_services[0].service_id }),
        }
      : {
          MODEL_FALLBACK_ID: "" as const,
        };

    const worker = yield* Cloudflare.Worker("PiAgent", {
      name,
      main: fileURLToPath(new URL("worker.js", agentBundle)),
      bundle: false,
      workersDev: { enabled: AGENT_CONFIG.workers_dev, previewsEnabled: AGENT_CONFIG.preview_urls },
      domain: null,
      compatibility: {
        date: AGENT_CONFIG.compatibility_date,
        flags: [...AGENT_CONFIG.compatibility_flags],
      },
      observability: {
        enabled: AGENT_CONFIG.observability.enabled,
        logs: { enabled: true, invocationLogs: AGENT_CONFIG.observability.logs.invocation_logs },
      },
      env: {
        ...AGENT_CONFIG.vars,
        ...sentry,
        PI_RELEASE_ID: release,
        PI_SCHEMA_ID: schema,
        AI: Cloudflare.Workers.AI(),
        CONVERSATIONS: Cloudflare.DurableObject("CONVERSATIONS", { className: "TigerConversation" }),
        BOT_RUNS: Cloudflare.DurableObject("BOT_RUNS", { className: "BotRun" }),
        ...stageEnv,
      },
    }).pipe(adopt(true), protectProduction);

    type AgentSharedEnv = Omit<NonNullable<(typeof worker)["Props"]["env"]>, "MODEL_GATEWAY">;

    type AgentProdStageEnv = Extract<typeof stageEnv, { readonly MODEL_FALLBACK_ID: typeof AGENT_CONFIG.vars.MODEL_FALLBACK_ID }>;

    type AgentSentryBindings = Exclude<typeof sentry, { readonly SENTRY_INCIDENTS_ENABLED: string }>;

    type AgentProdEnv = AgentSharedEnv & AgentProdStageEnv;

    type AgentTestTargetEnv = Omit<Env, "MODEL_GATEWAY">;

    type AgentStackOutput = { readonly workerName: Output.Output<string, never> };

    type AgentContractCheck = readonly [
      AssertNoViolations<BindingContractViolations<AgentProdEnv, Env, "PI_SCHEMA_ID">>,
      AssertNoViolations<BindingContractViolations<AgentSharedEnv, AgentTestTargetEnv, "PI_SCHEMA_ID">>,
      AssertAssignable<PiBotService, InstanceType<typeof AgentWorker>>,
      AssertAssignable<keyof typeof AgentModule, "BotRun" | "TigerConversation">,
      AssertNoViolations<BindingContractViolations<AgentSentryBindings, Partial<Env>>>,
    ];

    return { workerName: worker.workerName.as<string>() } satisfies CheckedOutput<AgentStackOutput, AgentContractCheck>;
  }));
}

export default piAgentStack(Effect.promise(agentBuildId));
