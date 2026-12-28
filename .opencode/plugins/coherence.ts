import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const MISSING = "Coherence advice is off: tools/coherence/advice.mjs is missing or failed. Run npm run setup inside nix develop.";

const EDIT_TOOLS = new Set(["edit", "write"]);

async function advice(root: string, path: string): Promise<string> {
  const script = join(root, "tools/coherence/advice.mjs");

  if (!existsSync(script)) return MISSING;

  try {
    return (await run("node", [script, path], { cwd: root })).stdout;
  } catch {
    return MISSING;
  }
}

export const CoherencePlugin = async ({ worktree }: { worktree: string }) => ({
  "tool.execute.after": async (input: { tool: string; args: { filePath?: string } }, output: { output: string }) => {
    const path = input.args.filePath;

    if (!EDIT_TOOLS.has(input.tool) || !path) return;
    const text = await advice(worktree, path);

    if (text) output.output = `${output.output}\n\n${text}`;
  },
});
