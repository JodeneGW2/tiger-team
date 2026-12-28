import * as Schema from "effect/Schema";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";

interface MenuOption {
  readonly type: number;
  readonly name: string;
  readonly options?: readonly MenuOption[];
}

export function commandPaths(): Set<string> {
  const paths = new Set<string>();

  function walk(prefix: string, options: readonly MenuOption[]): void {
    for (const option of options) {
      if (option.type !== 1 && option.type !== 2) continue;
      paths.add(`${prefix} ${option.name}`);
      walk(`${prefix} ${option.name}`, option.options ?? []);
    }
  }

  for (const command of COMMAND_DEFINITIONS) {
    paths.add(`/${command.name}`);
    walk(`/${command.name}`, "options" in command ? command.options : []);
  }

  return paths;
}

const bodySchema = Schema.Struct({ content: Schema.String, embeds: Schema.optional(Schema.Array(Schema.Unknown)) });

interface FakeMessage {
  readonly id: string;
  readonly content: string;
}

interface Channel {
  readonly id: string;
  readonly type: number;
  readonly name: string;
}

export function fakeDiscord(channels?: readonly Channel[]) {
  const calls: string[] = [];
  const messages: FakeMessage[] = [];
  const posts: string[] = [];
  const pins: string[] = [];
  const edits: string[] = [];
  let failPin = 0;
  let failPinStatus = 500;
  let next = 600_000_000_000_000_000n;

  const transport: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    calls.push(`${method} ${url.replace("https://discord.com/api/v10", "")}`);

    if (channels !== undefined && method === "GET" && url.endsWith("/channels")) return Response.json(channels);

    if (method === "GET") return Response.json([...messages].reverse().map(message => ({ author: { id: "100000000000000001" }, ...message })));

    if (method === "PUT") {
      if (failPin > 0) {
        failPin -= 1;

        return Response.json({ message: "Pin failed" }, { status: failPinStatus });
      }

      pins.push(url.split("/").at(-1) ?? "");

      return new Response(null, { status: 204 });
    }

    const { content } = Schema.decodeUnknownSync(bodySchema)(JSON.parse(String(init?.body)));

    if (method === "PATCH") {
      const id = url.split("/").at(-1) ?? "";
      const index = messages.findIndex(message => message.id === id);

      if (index < 0) return Response.json({ message: "Unknown Message" }, { status: 404 });
      messages[index] = { id, content };
      edits.push(String(init?.body));

      return Response.json(messages[index]);
    }

    next += 1n;
    const message = { id: String(next), content };

    messages.push(message);
    posts.push(String(init?.body));

    return Response.json(message);
  };

  return { calls, messages, posts, pins, edits, transport, failPins(count: number, status = 500) { failPin = count; failPinStatus = status; } };
}
