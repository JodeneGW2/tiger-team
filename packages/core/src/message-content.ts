import type { AiContentPart, AiMessage } from "./application.ts";

export function isParts(content: AiMessage["content"]): content is readonly AiContentPart[] {
  return Array.isArray(content);
}
