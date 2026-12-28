import { Stack } from "./agent-live/stack.ts";

export function quietStack(index = 1): Stack {
  return new Stack({
    service: {
      async startBot() { return { status: "accepted" }; },
      async pollBot() { return { status: "unanswered" }; },
      async completeBotTool() { return { status: "accepted" }; },
      async abortBot() { return true; },
    },
    gateway: { stats: new Map() },
  }, index);
}
