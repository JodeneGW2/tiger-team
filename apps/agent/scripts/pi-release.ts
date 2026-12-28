import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import { requireTestStage } from "../../bot/test-stage.ts";
import { AGENT_CONFIG } from "./agent-config.ts";
import { agentBuildId, agentSchemaId } from "./agent-build-id.ts";
import { inspectPiWorker, waitForPiDrain, waitForPiWorker, type PiCloudflare, type PiSchemaBinding } from "./pi-cloudflare.ts";
import { waitForPi } from "./pi-ready.ts";

export const agentDirectory = new URL("../", import.meta.url);

export function buildPi() {
  execFileSync("npm", ["run", "build"], { cwd: agentDirectory, stdio: "inherit" });
}

export type PiSchemaGate =
  | { readonly status: "match" }
  | { readonly status: "unknown"; readonly reason: "missing" | "unreadable"; readonly acknowledged: boolean; readonly message: string }
  | { readonly status: "changed"; readonly acknowledged: boolean; readonly message: string };

export function evaluatePiSchemaGate(
  observed: PiSchemaBinding,
  expected: string,
  environment: NodeJS.ProcessEnv = process.env,
): PiSchemaGate {
  if (observed.status === "known" && observed.id === expected) return { status: "match" };
  const revision = environment["GITHUB_SHA"];
  const acknowledged = revision !== undefined && revision.trim() !== "" && environment["TIGER_TEAM_PI_SCHEMA_REF"] === revision;

  if (observed.status === "unknown") {
    return {
      status: "unknown",
      reason: observed.reason,
      acknowledged,
      message: `The existing Pi Worker has an unknown storage schema because its PI_SCHEMA_ID binding is ${observed.reason}. Confirm the live schema and this commit in TIGER_TEAM_PI_SCHEMA_REF. Follow apps/agent/README.md.`,
    };
  }

  return {
    status: "changed",
    acknowledged,
    message: "The Pi storage contract changed. Follow apps/agent/README.md and confirm this commit in TIGER_TEAM_PI_SCHEMA_REF.",
  };
}

export async function releasePi(api: PiCloudflare, stage: string) {
  const prod = stage === "prod";
  const name = prod ? AGENT_CONFIG.name : `${AGENT_CONFIG.name}-${requireTestStage(stage)}`;
  const before = await inspectPiWorker(api, name, prod);

  if (prod) {
    const gate = evaluatePiSchemaGate(before.schema, await agentSchemaId(), process.env);

    if (gate.status !== "match" && !gate.acknowledged) {
      throw new Error(gate.message);
    }
  }

  await waitForPiDrain(api, before.namespaces);
  const releaseId = await agentBuildId();
  execFileSync(process.execPath, [
    "--import", fileURLToPath(new URL("./pi-upload-guard.ts", import.meta.url)),
    fileURLToPath(new URL("../../../node_modules/alchemy/bin/cli.js", import.meta.url)),
    "deploy", "--stage", stage, "--yes",
  ], {
    cwd: agentDirectory,
    env: {
      ...process.env,
      TIGER_TEAM_PI_SCRIPT: name,
      TIGER_TEAM_PI_NAMESPACES: JSON.stringify(before.namespaces),
      ALCHEMY_TELEMETRY_DISABLED: "1",
    },
    stdio: "inherit",
  });

  const after = await waitForPiWorker(api, name, prod);

  assert.deepEqual(after.namespaces, before.namespaces, "The Pi namespace identities changed.");

  const model = AGENT_CONFIG.vars.MODEL_ID;

  if (!model) throw new Error("The Pi model setting is required.");
  await waitForPi(name, stage, releaseId, model, prod ? AGENT_CONFIG.vars.MODEL_FALLBACK_ID || null : null);
  console.log("Pi RPC confirmed the release and model settings.");
}
