import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export const toolContent = Schema.Union([Schema.String, Schema.Array(Schema.Struct({ text: Schema.String }))]);

export function textOf(content: typeof toolContent.Type | null | undefined): string {
  if (content === undefined || content === null) return "";

  return Predicate.isString(content) ? content : content.map(part => part.text).join("");
}

export function sseReply(delta: Readonly<Record<string, Schema.Json>>, finish: "stop" | "tool_calls"): Response {
  const chunk = { id: "test", object: "chat.completion.chunk", created: 0, model: "claude-sonnet-5-6" };
  const first = { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] };
  const last = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] };

  return new Response(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}
