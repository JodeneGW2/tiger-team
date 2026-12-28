import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";
import { agentBundle } from "../../agent/scripts/agent-config.ts";
import { BOT_BUNDLE, readDebugId } from "../sentry-debug-id.ts";

const WORKERS = {
  bot: { project: "tiger-team-bot", bundle: BOT_BUNDLE },
  agent: { project: "tiger-team-agent", bundle: agentBundle },
} as const;

export type WorkerName = keyof typeof WORKERS;

export const MISSING_TOKEN_EXIT_CODE = 2;

export type WorkerUploadOutcome =
  | { readonly worker: WorkerName; readonly project: string; readonly status: "submitted"; readonly debugIds: readonly string[] }
  | { readonly worker: WorkerName; readonly project: string; readonly status: "failed"; readonly reason: string };

export type SourceMapUploadReport =
  | { readonly status: "submitted"; readonly results: readonly WorkerUploadOutcome[] }
  | { readonly status: "failed"; readonly results: readonly WorkerUploadOutcome[] }
  | { readonly status: "unknown"; readonly reason: "missing_token"; readonly workers: readonly WorkerName[] };

const STATUS_LABEL = {
  submitted: "submitted, assembly unconfirmed",
  failed: "failed",
  unknown: "unknown",
} as const;

function digest(directory: string): string {
  const hash = createHash("sha256");

  for (const name of readdirSync(directory).sort()) hash.update(name).update(readFileSync(join(directory, name)));

  return hash.digest("hex");
}

const SYNTHETIC_RUNTIME_CHUNK = /^rolldown-runtime-[^/]+\.m?js$/u;

const decodeCliManifest = Schema.decodeUnknownSync(Schema.Struct({ bin: Schema.Struct({ sentry: Schema.String }) }));

const decodeWorkerNames = Schema.decodeUnknownSync(Schema.Array(Schema.Literals(["bot", "agent"])));

export function bundleDebugIds(directory: string): string[] {
  const files = new Set(readdirSync(directory));
  const ids: string[] = [];

  for (const name of files) {
    if (!/\.m?js$/u.test(name)) continue;

    if (SYNTHETIC_RUNTIME_CHUNK.test(name) && !files.has(`${name}.map`)) continue;
    ids.push(readDebugId(readFileSync(join(directory, name), "utf8"), readFileSync(join(directory, `${name}.map`), "utf8")));
  }

  if (ids.length === 0) throw new Error(`${directory} holds no script with a source map.`);

  return ids;
}

export function installedCli(): string {
  const entry = createRequire(import.meta.url).resolve("sentry");
  const manifest = join(dirname(entry), "..", "package.json");
  const { bin } = decodeCliManifest(JSON.parse(readFileSync(manifest, "utf8")));

  return join(dirname(manifest), bin.sentry);
}

class UploadFailure extends Error {}

function requireSentryOrg(org: string | undefined = process.env["SENTRY_ORG"]): string {
  const trimmed = org?.trim();

  if (!trimmed) throw new UploadFailure("SENTRY_ORG is required to upload Sentry source maps.");

  return trimmed;
}

export function uploadBundle(
  directory: string,
  project: string,
  token: string,
  cli: string = installedCli(),
  org: string | undefined = process.env["SENTRY_ORG"],
): string[] {
  const organization = requireSentryOrg(org);
  const ids = bundleDebugIds(directory);
  const before = digest(directory);

  const result = spawnSync(process.execPath, [cli, "sourcemap", "upload", directory], {
    env: {
      ...process.env,
      SENTRY_AUTH_TOKEN: token,
      SENTRY_ORG: organization,
      SENTRY_PROJECT: project,
      SENTRY_FORCE_ENV_TOKEN: "1",
      SENTRY_CLI_NO_TELEMETRY: "1",
      SENTRY_CLI_NO_UPDATE_CHECK: "1",
      SENTRY_CLI_NO_PERSISTENCE: "1",
    },
    stdio: "ignore",
  });

  if (result.error) throw new UploadFailure("Sentry CLI failed to start.");

  if (result.status !== 0) {
    const exit = result.signal ? `signal ${result.signal}` : `exit code ${result.status ?? "unknown"}`;

    throw new UploadFailure(`Sentry CLI failed (${exit}).`);
  }

  if (digest(directory) !== before) throw new UploadFailure("The upload changed the files in the bundle.");

  return ids;
}

const SUMMARY_DETAIL_LIMIT = 240;

function cleanCell(text: string): string {
  const singleLine = text.replace(/\s+/gu, " ").replaceAll("|", "\\|").replaceAll("`", "'").trim();

  return singleLine.length <= SUMMARY_DETAIL_LIMIT ? singleLine : `${singleLine.slice(0, SUMMARY_DETAIL_LIMIT - 3)}...`;
}

export function uploadAll(
  names: readonly WorkerName[],
  token: string | undefined,
  upload: (directory: string, project: string, token: string) => string[] = uploadBundle,
): SourceMapUploadReport {
  if (!token) return { status: "unknown", reason: "missing_token", workers: [...names] };

  const results: WorkerUploadOutcome[] = [];

  for (const worker of names) {
    const { project, bundle } = WORKERS[worker];

    try {
      const debugIds = upload(fileURLToPath(bundle), project, token);

      results.push({ worker, project, status: "submitted", debugIds });
    } catch (error) {
      const reason = error instanceof UploadFailure ? error.message : "Upload failed.";

      results.push({ worker, project, status: "failed", reason });
    }
  }

  return results.some(entry => entry.status === "failed") ? { status: "failed", results } : { status: "submitted", results };
}

export function reportExitCode(report: SourceMapUploadReport): number {
  if (report.status === "submitted") return 0;

  if (report.status === "unknown") return MISSING_TOKEN_EXIT_CODE;

  return 1;
}

export function formatUploadSummary(report: SourceMapUploadReport, revision?: string): string {
  const lines = [`### Sentry source maps: ${STATUS_LABEL[report.status]}`, ""];

  if (revision) lines.push(`Revision: \`${cleanCell(revision)}\``, "");

  const descriptions = {
    unknown: "`SENTRY_AUTH_TOKEN` is missing. The source maps stay local.",
    submitted: "Source map chunks were submitted. Assembly is unconfirmed because the installed `sentry` CLI does not wait for it to finish.",
    failed: "At least one source map upload failed. Production deploy continued without stopping.",
  };

  lines.push(descriptions[report.status], "", "| Worker | Project | Status | Detail |", "| --- | --- | --- | --- |");

  if (report.status === "unknown") {
    for (const worker of report.workers) {
      lines.push(`| ${worker} | ${WORKERS[worker].project} | unknown | missing SENTRY_AUTH_TOKEN |`);
    }
  } else {
    for (const entry of report.results) {
      const detail = entry.status === "submitted" ? entry.debugIds.map(cleanCell).join(", ") : cleanCell(entry.reason);

      lines.push(`| ${entry.worker} | ${entry.project} | ${STATUS_LABEL[entry.status]} | ${detail} |`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function writeGitHubReport(
  report: SourceMapUploadReport,
  summaryPath: string | undefined,
  outputPath: string | undefined,
  revision?: string,
): void {
  if (summaryPath) appendFileSync(summaryPath, formatUploadSummary(report, revision), "utf8");

  if (outputPath) appendFileSync(outputPath, `status=${report.status}\n`, "utf8");
}

if (import.meta.main) {
  const names = decodeWorkerNames(process.argv.length > 2 ? process.argv.slice(2) : ["bot", "agent"]);
  const report = uploadAll(names, process.env["SENTRY_AUTH_TOKEN"]);

  if (report.status === "unknown") {
    console.error("Sentry source map upload status is unknown: SENTRY_AUTH_TOKEN is missing. The source maps stay local.");
  } else {
    for (const entry of report.results) {
      if (entry.status === "submitted") {
        console.log(`Submitted the ${entry.worker} source maps (assembly unconfirmed): ${entry.debugIds.join(", ")}.`);
      } else {
        console.error(`The ${entry.worker} source map upload failed. ${entry.reason}`);
      }
    }
  }

  writeGitHubReport(report, process.env["GITHUB_STEP_SUMMARY"], process.env["GITHUB_OUTPUT"], process.env["GITHUB_SHA"]);
  process.exitCode = reportExitCode(report);
}
