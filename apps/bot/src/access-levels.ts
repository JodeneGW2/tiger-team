import type { DiscordAdminOperation } from "./discord-admin-operations.ts";

export type Level = "see" | "access" | "hide" | "reset";

type Flags = Extract<DiscordAdminOperation, { kind: "channel_permissions" }>["permissions"];

const TEXT: Record<Exclude<Level, "hide" | "reset">, Flags> = { see: ["view", "history"], access: ["view", "send", "history", "reactions", "embeds", "attachments"] };

const VOICE: Record<Exclude<Level, "hide" | "reset">, Flags> = { see: ["view", "connect"], access: ["view", "connect", "speak"] };

const RESET: Flags = ["view", "send", "history", "reactions", "embeds", "attachments", "connect", "speak"];

export interface LevelChange {
  readonly permissions: Flags;
  readonly mode: "allow" | "deny" | "reset";
}

export function levelFlags(level: Level, type: number): LevelChange {
  if (level === "hide") return { permissions: ["view"], mode: "deny" };

  if (level === "reset") return { permissions: RESET, mode: "reset" };
  const voice = type === 2 || type === 13;

  if (type === 4) return { permissions: [...new Set([...TEXT[level], ...VOICE[level]])], mode: "allow" };

  return { permissions: voice ? VOICE[level] : TEXT[level], mode: "allow" };
}
