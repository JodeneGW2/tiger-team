import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);

const MISSING = "Coherence advice is off: tools/coherence/advice.mjs is missing or failed. Run npm run setup inside nix develop.";

const EDIT_TOOLS = new Set(["edit", "write"]);

function rootOf(start: string): string | null {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "tools/coherence/advice.mjs"))) return dir;

    if (dirname(dir) === dir) return null;
  }
}

async function advice(cwd: string, path: string): Promise<string> {
  const root = rootOf(cwd);

  if (root === null) return MISSING;

  try {
    return (await run("node", [join(root, "tools/coherence/advice.mjs"), path], { cwd: root })).stdout;
  } catch {
    return MISSING;
  }
}

export default function coherence(pi: ExtensionAPI): void {
  pi.on("tool_result", async (event, ctx) => {
    const path = event.input["path"];

    if (event.isError || !EDIT_TOOLS.has(event.toolName) || !path) return undefined;
    const text = await advice(ctx.cwd, resolve(ctx.cwd, String(path)));

    return text ? { content: [...event.content, { type: "text", text }] } : undefined;
  });
}
