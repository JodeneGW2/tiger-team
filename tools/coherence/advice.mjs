import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../", import.meta.url)));

const hook = resolve(repo, "tools/coherence/hook.sh");

const SETUP = "Coherence advice is off: the hook is missing or failed. Run npm run setup inside nix develop.";

function adviceFor(path) {
  const event = { cwd: repo, tool_name: "Edit", tool_input: { file_path: resolve(path) } };

  const run = spawnSync("sh", [hook, "hook", "PostToolUse"], { cwd: repo, input: JSON.stringify(event), encoding: "utf8" });

  if (run.error || run.status !== 0) return SETUP;

  try {
    return JSON.parse(run.stdout).hookSpecificOutput?.additionalContext ?? "";
  } catch {
    return "";
  }
}

const blocks = new Set(process.argv.slice(2).flatMap(path => adviceFor(path).split("\n\n")).filter(Boolean));

process.stdout.write([...blocks].join("\n\n"));
