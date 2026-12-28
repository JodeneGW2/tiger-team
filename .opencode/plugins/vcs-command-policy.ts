import { applyCommandPolicy } from "../../scripts/vcs-command-policy.js";

const SHELL_TOOLS = new Set(["bash", "shell"]);

export const VcsCommandPolicyPlugin = async ({ directory }: { directory?: string }) => ({
  "tool.execute.before": async (input: { tool: string }, output: { args: { command?: string; workdir?: string } }) => {
    if (!SHELL_TOOLS.has(input.tool)) return;
    const result = applyCommandPolicy(output.args.command ?? "", output.args.workdir ?? directory);

    if (result.action === "block") throw new Error(result.reason);
  },
});
