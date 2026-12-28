import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applyCommandPolicy } from "../../scripts/vcs-command-policy.js";

export default function vcsCommandPolicy(pi: ExtensionAPI): void {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash") return undefined;
    const result = applyCommandPolicy(String(event.input["command"] ?? ""), ctx.cwd);

    return result.action === "block" ? { block: true, reason: result.reason } : undefined;
  });
}
