export const HOOK_BYPASS_REASON: string;

export const FENCE_TAMPER_REASON: string;

export type CommandPolicyResult =
  | { action: "allow" }
  | { action: "block"; reason: string };

export function applyCommandPolicy(command: string, cwd?: string | null): CommandPolicyResult;
