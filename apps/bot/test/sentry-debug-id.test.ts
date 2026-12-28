import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath, URL } from "node:url";
import { rolldown } from "rolldown";
import * as Schema from "effect/Schema";
import { readDebugId, sentryDebugIds, stampDebugId } from "../sentry-debug-id.ts";
import {
  MISSING_TOKEN_EXIT_CODE,
  bundleDebugIds,
  formatUploadSummary,
  installedCli,
  reportExitCode,
  uploadAll,
  uploadBundle,
  writeGitHubReport,
} from "../scripts/upload-sourcemaps.ts";

const decodeSourceMap = Schema.decodeUnknownSync(Schema.Struct({ mappings: Schema.String, sources: Schema.Array(Schema.String) }));

const decodeUploadLog = Schema.decodeUnknownSync(Schema.Struct({ argv: Schema.Array(Schema.String), org: Schema.String, project: Schema.String, forced: Schema.String, token: Schema.String }));

const decodeCauseResult = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String, summary: Schema.String }));

interface DebugScope {
  _sentryDebugIds?: Record<string, string>;
  _sentryDebugIdIdentifier?: string;
  ran?: boolean;
}

const SOURCE = "export default { fetch() { throw new Error('boom'); } };\n";

async function build(directory: string, plugins: ReturnType<typeof sentryDebugIds>[]) {
  const source = join(directory, "src");

  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "main.js"), SOURCE);

  const bundle = await rolldown({ input: join(source, "main.js"), plugins });
  const result = await bundle.write({ dir: join(directory, "out"), cleanDir: true, format: "esm", sourcemap: "hidden", minify: true });

  await bundle.close();

  return result.output;
}

function withDirectory<T>(run: (directory: string) => Promise<T> | T): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "tiger-debug-id-"));

  return Promise.resolve(run(directory)).finally(() => rmSync(directory, { recursive: true, force: true }));
}

test("a built bundle and its map carry one debug ID, and the files on disk are the build output", () => withDirectory(async directory => {
  const output = await build(directory, [sentryDebugIds()]);
  const chunk = output.find(file => file.type === "chunk");
  const code = readFileSync(join(directory, "out", "main.js"), "utf8");
  const map = readFileSync(join(directory, "out", "main.js.map"), "utf8");

  assert.ok(chunk?.type === "chunk");
  assert.equal(code, chunk.code);
  assert.deepEqual(bundleDebugIds(join(directory, "out")), [readDebugId(code, map)]);
}));

test("the stamp moves no mapped position", () => withDirectory(async directory => {
  await build(directory, []);

  const plain = decodeSourceMap(JSON.parse(readFileSync(join(directory, "out", "main.js.map"), "utf8")));

  await build(directory, [sentryDebugIds()]);

  const stamped = decodeSourceMap(JSON.parse(readFileSync(join(directory, "out", "main.js.map"), "utf8")));

  assert.deepEqual(stamped, plain);
}));

test("the bundle registers its ID under the stack of its own file, where the SDK looks for it", () => {
  const { code, debugId } = stampDebugId("globalThis.ran = true;\n//# sourceMappingURL=worker.js.map\n", "{\"version\":3,\"mappings\":\"\"}");
  const scope: DebugScope = {};

  runInNewContext(code, scope, { filename: "worker.js" });

  assert.equal(scope.ran, true);
  assert.deepEqual(Object.values(scope._sentryDebugIds ?? {}), [debugId]);
  assert.equal(scope._sentryDebugIdIdentifier, `sentry-dbid-${debugId}`);
  assert.match(Object.keys(scope._sentryDebugIds ?? {})[0] ?? "", /worker\.js/u);
});

test("an embedded source map directive does not move code after it", () => {
  const source = "const sample = `first\n//# sourceMappingURL=inner.map\nlast`;\n//# sourceMappingURL=main.js.map";
  const { code } = stampDebugId(source, "{}");

  assert.ok(code.startsWith(source.slice(0, source.lastIndexOf("//#"))));
  assert.ok(code.endsWith("//# sourceMappingURL=main.js.map"));
});

test("the source map comment stays the last line", () => {
  const { code } = stampDebugId("run();\n//# sourceMappingURL=worker.js.map\n", "{\"version\":3}");

  assert.equal(code.trimEnd().split("\n").pop(), "//# sourceMappingURL=worker.js.map");
});

test("one bundle always gets one ID and another bundle another", () => {
  const first = stampDebugId("run(1);\n", "{}");

  assert.equal(stampDebugId("run(1);\n", "{}").debugId, first.debugId);
  assert.notEqual(stampDebugId("run(2);\n", "{}").debugId, first.debugId);
});

test("a stamped bundle comes back unchanged", () => {
  const first = stampDebugId("run();\n", "{}");
  const again = stampDebugId(first.code, first.map);

  assert.deepEqual(again, first);
});

test("a map of another build is refused", () => {
  const first = stampDebugId("run(1);\n", "{}");
  const other = stampDebugId("run(2);\n", "{}");

  assert.throws(() => readDebugId(first.code, other.map), /disagree/u);
  assert.throws(() => readDebugId("run();\n", first.map), /does not register/u);
});

test("the installed CLI can run the source map upload command", () => {
  const help = execFileSync(process.execPath, [installedCli(), "sourcemap", "upload", "--help"], { encoding: "utf8", env: { SENTRY_CLI_NO_TELEMETRY: "1", SENTRY_CLI_NO_UPDATE_CHECK: "1" } });

  assert.match(help, /sentry sourcemap upload/u);
});

test("an upload names every script, hands the CLI no token, and refuses a CLI that rewrites a file", () => withDirectory(directory => {
  const bundle = join(directory, "bundle");
  const stamped = stampDebugId("run();\n", "{}");

  mkdirSync(bundle);
  writeFileSync(join(bundle, "main.js"), stamped.code);
  writeFileSync(join(bundle, "main.js.map"), stamped.map);
  writeFileSync(join(bundle, "module.wasm"), "wasm");

  const log = join(directory, "calls");
  const cli = join(directory, "cli.cjs");

  writeFileSync(cli, `
    const { appendFileSync, writeFileSync } = require("node:fs");
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), org: process.env.SENTRY_ORG, project: process.env.SENTRY_PROJECT, forced: process.env.SENTRY_FORCE_ENV_TOKEN, token: process.env.SENTRY_AUTH_TOKEN }) + "\\n");
    if (process.env.REWRITE === "1") writeFileSync(${JSON.stringify(join(bundle, "main.js"))}, "changed");
  `);

  assert.throws(() => uploadBundle(bundle, "tiger-team-bot", "synthetic-token", cli, ""), /SENTRY_ORG/u);

  assert.deepEqual(uploadBundle(bundle, "tiger-team-bot", "synthetic-token", cli, "example-org"), [stamped.debugId]);
  assert.deepEqual(decodeUploadLog(JSON.parse(readFileSync(log, "utf8").trim())), {
    argv: ["sourcemap", "upload", bundle],
    org: "example-org",
    project: "tiger-team-bot",
    forced: "1",
    token: "synthetic-token",
  });

  process.env["REWRITE"] = "1";

  try {
    assert.throws(() => uploadBundle(bundle, "tiger-team-bot", "synthetic-token", cli, "example-org"), /changed the files/u);
  } finally {
    delete process.env["REWRITE"];
  }

  assert.deepEqual(readdirSync(bundle).sort(), ["main.js", "main.js.map", "module.wasm"]);
}));

test("bundleDebugIds allows Rolldown's mapless runtime chunk and still refuses an unmapped app chunk", () => withDirectory(directory => {
  const bundle = join(directory, "bundle");
  const stamped = stampDebugId("run();\n", "{}");

  mkdirSync(bundle);
  writeFileSync(join(bundle, "main.js"), stamped.code);
  writeFileSync(join(bundle, "main.js.map"), stamped.map);
  writeFileSync(join(bundle, "rolldown-runtime-abc123.js"), "var __esmMin = fn => fn;\n");

  assert.deepEqual(bundleDebugIds(bundle), [stamped.debugId]);

  writeFileSync(join(bundle, "lazy-abc123.js"), "export const x = 1;\n");

  assert.throws(() => bundleDebugIds(bundle), { code: "ENOENT" });
}));

function workflowStep(workflow: string, name: string): string {
  const marker = `      - name: ${name}\n`;
  const start = workflow.indexOf(marker);

  assert.notEqual(start, -1, `Missing workflow step: ${name}`);

  const next = workflow.indexOf("\n      - ", start + marker.length);

  return next === -1 ? workflow.slice(start) : workflow.slice(start, next + 1);
}

function stepRunScript(step: string): string {
  const marker = "        run: |\n";
  const start = step.indexOf(marker);

  assert.notEqual(start, -1, "Missing multiline run block in workflow step.");

  const body = step.slice(start + marker.length).split("\n");
  const lines: string[] = [];

  for (const line of body) {
    if (line === "") {
      lines.push("");
      continue;
    }

    if (!line.startsWith("          ")) break;
    lines.push(line.slice(10));
  }

  return lines.join("\n");
}

test("without SENTRY_AUTH_TOKEN, the upload script exits 2 and records unknown state", () => withDirectory(directory => {
  const summary = join(directory, "summary.md");
  const output = join(directory, "output.txt");
  const script = fileURLToPath(new URL("../scripts/upload-sourcemaps.ts", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "SENTRY_AUTH_TOKEN"));
  const revision = "0123456789abcdef0123456789abcdef01234567";

  writeFileSync(summary, "");
  writeFileSync(output, "");

  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, GITHUB_SHA: revision },
  });

  assert.equal(result.status, 2, `expected exit 2, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(readFileSync(output, "utf8"), /^status=unknown$/mu);

  const summaryText = readFileSync(summary, "utf8");

  assert.match(summaryText, /unknown/iu);
  assert.match(summaryText, /SENTRY_AUTH_TOKEN/u);
  assert.match(summaryText, /\bbot\b/u);
  assert.match(summaryText, /\bagent\b/u);
  assert.match(summaryText, new RegExp(revision, "u"));
}));

test("deploy.yml keeps source map upload non-blocking and surfaces submitted, unknown, or failed states", () => withDirectory(directory => {
  const workflow = readFileSync(new URL("../../../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const uploadStep = workflowStep(workflow, "Upload Sentry source maps");

  assert.match(uploadStep, /^\s+id: sourcemaps$/mu);
  assert.match(uploadStep, /^\s+continue-on-error: true$/mu);
  assert.match(uploadStep, /^\s+SENTRY_AUTH_TOKEN: \$\{\{ secrets\.SENTRY_AUTH_TOKEN \}\}$/mu);
  assert.match(uploadStep, /^\s+SENTRY_ORG: \$\{\{ vars\.SENTRY_ORG \}\}$/mu);
  assert.match(uploadStep, /^\s+GITHUB_SHA: \$\{\{ inputs\.ref \}\}$/mu);
  assert.equal(workflow.match(/secrets\.SENTRY_AUTH_TOKEN/gu)?.length, 1, "SENTRY_AUTH_TOKEN must stay scoped to the upload step.");

  const warnStep = workflowStep(workflow, "Warn when Sentry source maps did not upload");

  assert.doesNotMatch(warnStep, /^\s+SENTRY_AUTH_TOKEN:/mu);
  assert.doesNotMatch(warnStep, /secrets\./u);
  assert.doesNotMatch(warnStep, /'uploaded'/u);

  const script = stepRunScript(warnStep);

  const submittedSummary = join(directory, "submitted.md");

  writeFileSync(submittedSummary, "");

  const submittedRun = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", GITHUB_STEP_SUMMARY: submittedSummary, UPLOAD_STATUS: "submitted", UPLOAD_OUTCOME: "success" },
  });

  assert.equal(submittedRun.status, 0, submittedRun.stderr);
  assert.match(submittedRun.stdout, /::notice title=Sentry source maps::.*submitted, assembly unconfirmed/u);
  assert.equal(readFileSync(submittedSummary, "utf8"), "");

  for (const status of ["unknown", "failed"] as const) {
    const summary = join(directory, `${status}.md`);

    writeFileSync(summary, "");

    const run = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", GITHUB_STEP_SUMMARY: summary, UPLOAD_STATUS: status, UPLOAD_OUTCOME: "failure" },
    });

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`::warning title=Sentry source maps::.*${status}`, "u"));
  }

  for (const outcome of ["success", "failure"] as const) {
    const fallbackSummary = join(directory, `fallback-${outcome}.md`);

    writeFileSync(fallbackSummary, "");

    const fallback = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", GITHUB_STEP_SUMMARY: fallbackSummary, UPLOAD_STATUS: "", UPLOAD_OUTCOME: outcome },
    });

    assert.equal(fallback.status, 0, fallback.stderr);
    assert.match(fallback.stdout, /::warning title=Sentry source maps::.*unknown/u);
    const text = readFileSync(fallbackSummary, "utf8");

    assert.match(text, /### Sentry source maps: unknown/u);
    assert.doesNotMatch(text, /### Sentry source maps: failed/u);
    assert.match(text, new RegExp(outcome, "u"));
  }
}));

test("uploadAll and report formatting report submitted with unconfirmed assembly, alongside failed and unknown", () => withDirectory(directory => {
  const calls: string[] = [];

  const unknown = uploadAll(["bot", "agent"], undefined, (_dir, project) => {
    calls.push(project);

    return [];
  });

  assert.equal(unknown.status, "unknown");
  assert.equal(reportExitCode(unknown), MISSING_TOKEN_EXIT_CODE);
  assert.deepEqual(calls, []);

  const submitted = uploadAll(["bot", "agent"], "synthetic-token", (_dir, project) => [`id-${project}`]);

  assert.equal(submitted.status, "submitted");
  assert.equal(reportExitCode(submitted), 0);
  const submittedSummary = formatUploadSummary(submitted, "abc1234");
  const submittedOutput = join(directory, "submitted.out");

  writeGitHubReport(submitted, undefined, submittedOutput, "abc1234");
  assert.equal(readFileSync(submittedOutput, "utf8"), "status=submitted\n");
  assert.match(submittedSummary, /^### Sentry source maps: submitted, assembly unconfirmed$/mu);
  assert.doesNotMatch(submittedSummary, /^### Sentry source maps: uploaded$/mu);
  assert.doesNotMatch(submittedSummary, /^### Sentry source maps: pending$/mu);
  assert.match(submittedSummary, /assembly/iu);
  assert.match(submittedSummary, /\| bot \| tiger-team-bot \| submitted, assembly unconfirmed \| id-tiger-team-bot \|/u);
  assert.match(submittedSummary, /\| agent \| tiger-team-agent \| submitted, assembly unconfirmed \| id-tiger-team-agent \|/u);

  const partial = uploadAll(["bot", "agent"], "synthetic-token", (_dir, project) => {
    if (project === "tiger-team-agent") throw new Error("HTTP 502\n| `bad`");

    return ["id-bot"];
  });

  assert.equal(partial.status, "failed");
  assert.equal(reportExitCode(partial), 1);

  const summaryPath = join(directory, "partial.md");
  const outputPath = join(directory, "partial.out");

  writeGitHubReport(partial, undefined, undefined);
  writeGitHubReport(partial, summaryPath, outputPath, "abc1234");

  const partialSummary = readFileSync(summaryPath, "utf8");

  assert.equal(readFileSync(outputPath, "utf8"), "status=failed\n");
  assert.match(partialSummary, /^### Sentry source maps: failed$/mu);
  assert.match(partialSummary, /\| bot \| tiger-team-bot \| submitted, assembly unconfirmed \| id-bot \|/u);
  assert.match(partialSummary, /\| agent \| tiger-team-agent \| failed \| Upload failed\. \|/u);
  assert.equal(partialSummary.includes("HTTP 502"), false);

  const allFailed = uploadAll(["bot", "agent"], "synthetic-token", () => {
    throw new Error("timeout");
  });

  assert.equal(allFailed.status, "failed");
  assert.equal(reportExitCode(allFailed), 1);
}));

test("uploadBundle and uploadAll discard CLI output and omit raw exception text and causes", () => withDirectory(directory => {
  const bundle = join(directory, "bundle");
  const stamped = stampDebugId("run();\n", "{}");

  mkdirSync(bundle);
  writeFileSync(join(bundle, "main.js"), stamped.code);
  writeFileSync(join(bundle, "main.js.map"), stamped.map);

  const sentrySecretPart = "fake+secret/val=";
  const sentryToken = ["sntrys", "eyJ0ZXN0IjoxfQ==", sentrySecretPart].join("_");
  const plainToken = "fake-token+alpha/beta==";
  const scriptUrl = new URL("../scripts/upload-sourcemaps.ts", import.meta.url).href;
  const cli = join(directory, "cli.cjs");
  const harness = join(directory, "harness.mjs");
  const errorFile = join(directory, "error.txt");

  writeFileSync(cli, `
    const token = process.env.SENTRY_AUTH_TOKEN ?? "";
    const encoded = encodeURIComponent(token);
    const hex = Buffer.from(token, "utf8").toString("hex");
    const reversed = token.split("").reverse().join("");
    const payload = [
      "HTTP 502 Bad Gateway on /artifactbundle/assemble/",
      "raw=" + token,
      "url=" + encoded,
      "lower=" + encoded.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()),
      "b64=" + Buffer.from(token, "utf8").toString("base64"),
      "b64url=" + Buffer.from(token, "utf8").toString("base64url"),
      "basic=" + Buffer.from(token + ":", "utf8").toString("base64"),
      "hex=" + hex,
      "HEX=" + hex.toUpperCase(),
      "rev=" + reversed,
      "Authorization: Bearer other-fake-bearer-999",
      "SENTRY_AUTH_TOKEN=inline-fake-token-888",
      "dsn=https://fake-user-111:fake-pass-222@o1.ingest.sentry.io/42",
    ].join("\\n") + "\\n";
    process.stdout.write(payload);
    process.stderr.write(payload);
    if (process.env.CLI_MODE === "warn") process.exit(0);
    if (process.env.CLI_MODE === "signal") process.kill(process.pid, "SIGTERM");
    process.exit(17);
  `);

  writeFileSync(harness, `
    import { writeFileSync } from "node:fs";
    import { uploadBundle } from ${JSON.stringify(scriptUrl)};
    try {
      const ids = uploadBundle(${JSON.stringify(bundle)}, "tiger-team-bot", process.env.SENTRY_AUTH_TOKEN ?? "", ${JSON.stringify(cli)});
      writeFileSync(${JSON.stringify(errorFile)}, "OK:" + ids.join(","));
    } catch (error) {
      writeFileSync(${JSON.stringify(errorFile)}, "ERR:" + (error instanceof Error ? error.message : String(error)));
    }
  `);

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "SENTRY_AUTH_TOKEN" && name !== "SENTRY_TOKEN"));

  for (const token of [sentryToken, plainToken]) {
    const encoded = encodeURIComponent(token);
    const hex = Buffer.from(token, "utf8").toString("hex");
    const reversed = token.split("").reverse().join("");

    const forbidden = [
      token,
      encoded,
      encoded.replace(/%[0-9A-F]{2}/gu, match => match.toLowerCase()),
      Buffer.from(token, "utf8").toString("base64"),
      Buffer.from(token, "utf8").toString("base64url"),
      Buffer.from(`${token}:`, "utf8").toString("base64"),
      hex,
      hex.toUpperCase(),
      reversed,
      "other-fake-bearer-999",
      "inline-fake-token-888",
      "fake-user-111",
      "fake-pass-222",
      "HTTP 502",
    ];

    for (const [mode, expected] of [
      ["fail", "ERR:Sentry CLI failed (exit code 17)."],
      ["signal", "ERR:Sentry CLI failed (signal SIGTERM)."],
      ["warn", `OK:${stamped.debugId}`],
    ] as const) {
      const run = spawnSync(process.execPath, [harness], {
        encoding: "utf8",
        env: { ...baseEnv, SENTRY_AUTH_TOKEN: token, SENTRY_ORG: "example-org", CLI_MODE: mode },
      });

      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, "", `${mode}: stdout must stay empty`);
      assert.equal(run.stderr, "", `${mode}: stderr must stay empty`);
      const recorded = readFileSync(errorFile, "utf8");

      assert.equal(recorded, expected);

      for (const secret of forbidden) {
        assert.equal(recorded.includes(secret), false, `${mode}: error message leaked synthetic credential`);
      }
    }
  }

  const hexPlain = Buffer.from(plainToken, "utf8").toString("hex");
  const reversedPlain = plainToken.split("").reverse().join("");

  const previousToken = process.env["SENTRY_AUTH_TOKEN"];
  const previousOrg = process.env["SENTRY_ORG"];
  process.env["SENTRY_AUTH_TOKEN"] = plainToken;
  process.env["SENTRY_ORG"] = "example-org";
  process.env["CLI_MODE"] = "fail";

  try {
    const cliReport = uploadAll(["bot"], plainToken, (_dir, _project, token) => uploadBundle(bundle, "tiger-team-bot", token, cli));

    assert.equal(cliReport.status, "failed");
    const cliSummary = formatUploadSummary(cliReport);

    assert.match(cliSummary, /\| bot \| tiger-team-bot \| failed \| Sentry CLI failed \(exit code 17\)\. \|/u);
    assert.equal(cliSummary.includes(plainToken), false);
    assert.equal(cliSummary.includes(hexPlain), false);
  } finally {
    if (previousToken === undefined) delete process.env["SENTRY_AUTH_TOKEN"];
    else process.env["SENTRY_AUTH_TOKEN"] = previousToken;

    if (previousOrg === undefined) delete process.env["SENTRY_ORG"];
    else process.env["SENTRY_ORG"] = previousOrg;
    delete process.env["CLI_MODE"];
  }

  const causeHarness = join(directory, "cause-harness.mjs");
  const causeResultFile = join(directory, "cause-result.json");

  writeFileSync(causeHarness, `
    import { writeFileSync } from "node:fs";
    import { formatUploadSummary, uploadAll } from ${JSON.stringify(scriptUrl)};
    const report = uploadAll(["bot"], ${JSON.stringify(plainToken)}, () => {
      throw new Error(${JSON.stringify(`raw-message ${plainToken} ${hexPlain}`)}, {
        cause: new Error(${JSON.stringify(`raw-cause ${reversedPlain}`)}),
      });
    });
    writeFileSync(${JSON.stringify(causeResultFile)}, JSON.stringify({
      status: report.status,
      summary: formatUploadSummary(report),
    }));
  `);

  const causeRun = spawnSync(process.execPath, [causeHarness], {
    encoding: "utf8",
    env: { ...baseEnv, SENTRY_AUTH_TOKEN: plainToken },
  });

  assert.equal(causeRun.status, 0, causeRun.stderr);
  assert.equal(causeRun.stdout, "", "exception path stdout must stay empty");
  assert.equal(causeRun.stderr, "", "exception path stderr must stay empty");

  const causeResult = decodeCauseResult(
    JSON.parse(readFileSync(causeResultFile, "utf8")),
  );

  assert.equal(causeResult.status, "failed");
  assert.match(causeResult.summary, /\| bot \| tiger-team-bot \| failed \| Upload failed\. \|/u);

  for (const leaked of [plainToken, hexPlain, reversedPlain, "raw-message", "raw-cause"]) {
    assert.equal(causeResult.summary.includes(leaked), false);
  }
}));
