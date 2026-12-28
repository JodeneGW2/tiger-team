import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { toError } from "@tiger/core/error";

const decodeString = Schema.decodeUnknownSync(Schema.String);

export function partialReply(raw: string): string {
  const prefix = /^\s*(?:```(?:json)?\s*)?\{\s*"reply"\s*:\s*"/u.exec(raw);

  if (!prefix) return "";
  const start = prefix[0].length;
  let end = start;

  while (end < raw.length && raw[end] !== '"') {
    if (raw[end] !== "\\") {
      end++;
      continue;
    }

    const length = raw[end + 1] === "u" ? 6 : 2;

    if (end + length > raw.length) break;
    end += length;
  }

  try {
    const value = decodeString(JSON.parse('"' + raw.slice(start, end) + '"'));

    return value.slice(0, 2000).replace(/[\uD800-\uDBFF]$/u, "");
  } catch {
    return "";
  }
}

export function streamFromProducer<R>(
  produce: (emit: (chunk: Uint8Array) => void) => Effect.Effect<void, never, R>,
): Effect.Effect<ReadableStream<Uint8Array>, never, R> {
  return Effect.gen(function*() {
    const cancelled = Deferred.makeUnsafe<void>();
    let stop = (): void => undefined;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    let open = true;
    let out: ReadableStreamDefaultController<Uint8Array> | undefined;

    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        open = false;
        Deferred.doneUnsafe(cancelled, Exit.void);

        return stopped;
      },
      start(controller) { out = controller; },
    });

    yield* Effect.forkDetach(Effect.raceFirst(produce(chunk => { if (open) out?.enqueue(chunk); }), Deferred.await(cancelled)).pipe(
      Effect.ensuring(Effect.sync(() => {
        if (open) out?.close();
        stop();
      })),
    ));

    return stream;
  });
}

export function streamRosterReply<E, R>(
  run: (onPartial: (raw: string) => void) => Effect.Effect<Response, E, R>,
): Effect.Effect<Response, never, R> {
  return Effect.gen(function*() {
    const encoder = new TextEncoder();
    let sent = "";

    const stream = yield* streamFromProducer(emit => {
      const write = (frame: { delta: string } | { status: number; result: unknown }) => { emit(encoder.encode(JSON.stringify(frame) + "\n")); };

      return run(raw => {
        const text = partialReply(raw);

        if (text.length > sent.length && text.startsWith(sent)) {
          write({ delta: text.slice(sent.length) });
          sent = text;
        }
      }).pipe(
        Effect.flatMap(result =>
          Effect.tryPromise({ try: () => result.json(), catch: toError }).pipe(
            Effect.map(body => write({ status: result.status, result: body })),
          ),
        ),
        Effect.catchCause(() => Effect.sync(() => write({ status: 503, result: { error: "The assistant lost its connection. Try again." } }))),
      );
    });

    return new Response(stream, { headers: {
      "Content-Type": "application/x-ndjson", "Cache-Control": "private, no-store, no-transform",
      "X-Robots-Tag": "noindex, nofollow", Vary: "Cookie, Accept",
    } });
  });
}
