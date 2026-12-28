import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";

const decodeFrame = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ delta: Schema.String }),
  Schema.Struct({ status: Schema.Int.check(Schema.isGreaterThanOrEqualTo(200), Schema.isLessThanOrEqualTo(599)), result: Schema.Json }),
]), strictFields);

export async function readRosterStream(response: Response, update: (text: string) => void): Promise<Response> {
  if (!response.ok || !response.body || !response.headers.get("Content-Type")?.startsWith("application/x-ndjson")) return response;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let text = "";

  try {
    for (;;) {
      const part = await reader.read();

      if (part.done) throw new Error("The reply ended early. Try again.");
      buffer += part.value;

      if (buffer.length > 64000) throw new Error("The reply was too large.");
      let newline;

      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = decodeFrame(JSON.parse(buffer.slice(0, newline)));
        buffer = buffer.slice(newline + 1);

        if ("status" in message) return Response.json(message.result, { status: message.status });
        text += message.delta;

        if (text.length > 2000) throw new Error("The reply was too long.");
        update(text);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
