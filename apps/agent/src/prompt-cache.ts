import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const jsonObject = Schema.Record(Schema.String, Schema.Json);

const chatMessage = Schema.StructWithRest(
  Schema.Struct({ role: Schema.String, content: Schema.optional(Schema.Json) }),
  [jsonObject],
);

const chatTool = Schema.StructWithRest(
  Schema.Struct({ function: Schema.StructWithRest(Schema.Struct({ name: Schema.String }), [jsonObject]) }),
  [jsonObject],
);

const decodeChatPayload = Schema.decodeUnknownOption(Schema.StructWithRest(
  Schema.Struct({
    messages: Schema.Array(chatMessage),
    tools: Schema.optional(Schema.Array(chatTool)),
  }),
  [jsonObject],
));

const decodeContentBlocks = Schema.decodeUnknownOption(Schema.Union([
  Schema.String.pipe(Schema.decodeTo(
    Schema.Array(Schema.Json),
    SchemaTransformation.transform({
      decode: (text): readonly Schema.Json[] => [{ type: "text", text }],
      encode: () => "",
    }),
  )),
  Schema.Array(Schema.Json),
]));

const FIVE_MINUTES = { type: "ephemeral", ttl: "5m" } as const;

const ONE_HOUR = { type: "ephemeral", ttl: "1h" } as const;

export function createPromptCacheWarning(): () => void {
  let warned = false;

  return () => {
    if (warned) return;
    warned = true;
    console.warn(JSON.stringify({ event: "claude_prompt_cache_skipped", reason: "unexpected_payload" }));
  };
}

export async function claudeCacheRequest(request: Request, mode: "agent" | "off", warn: () => void = createPromptCacheWarning()): Promise<Request> {
  const parsed = decodeChatPayload(await request.clone().json().catch(() => undefined));

  if (Option.isNone(parsed)) {
    warn();

    return request;
  }

  const messages: Record<string, Schema.Json | undefined>[] = parsed.value.messages.map(message => ({ ...message }));
  const tools = parsed.value.tools?.map(tool => ({ ...tool }));

  const system = messages.findLast(message => message["role"] === "system" || message["role"] === "developer");
  const user = messages.find(message => message["role"] === "user");
  const content = decodeContentBlocks(user?.["content"]);

  if (mode === "agent" && system && user && Option.isSome(content)) {
    tools?.sort((left, right) => left.function.name.localeCompare(right.function.name, "en"));
    const lastTool: Record<string, Schema.Json | undefined> | undefined = tools?.at(-1);

    if (lastTool) lastTool["cache_control"] = ONE_HOUR;
    system["cache_control"] = ONE_HOUR;

    user["content"] = [{ type: "text", text: "Use the request data below to answer the current member.", cache_control: FIVE_MINUTES }, ...content.value];

    const tail = messages.at(-1);

    if (tail?.["role"] === "tool") tail["cache_control"] = FIVE_MINUTES;
  }

  const payload = { ...parsed.value, messages, tools, prompt_cache_options: { mode: "explicit" } };

  const headers = new Headers(request.headers);
  headers.delete("Content-Length");

  return new Request(request, { method: "POST", headers, body: JSON.stringify(payload) });
}
