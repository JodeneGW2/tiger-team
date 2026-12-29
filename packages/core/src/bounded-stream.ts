export type BoundedReader = Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel">;

export type BoundedStreamSource = {
  getReader(): Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock">;
};

export async function readBoundedText(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">,
  limit: number,
  decoder = new TextDecoder(),
): Promise<string | null> {
  let size = 0;
  let text = "";

  for (;;) {
    const chunk = await reader.read();

    if (chunk.done) return text + decoder.decode();
    size += chunk.value.byteLength;

    if (size > limit) return null;
    text += decoder.decode(chunk.value, { stream: true });
  }
}

export async function readBoundedBytes(
  reader: BoundedReader,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  let buffer = new Uint8Array(0);
  let size = 0;

  for (;;) {
    const chunk = await reader.read();

    if (chunk.done) break;
    const { value } = chunk;

    if (value.byteLength === 0) continue;
    const nextSize = size + value.byteLength;

    if (nextSize > limit) {
      await reader.cancel().catch(() => undefined);

      return null;
    }

    if (nextSize > buffer.byteLength) {
      const nextCapacity = Math.min(limit, Math.max(nextSize, buffer.byteLength * 2));
      const grown = new Uint8Array(nextCapacity);

      grown.set(buffer.subarray(0, size));
      buffer = grown;
    }

    buffer.set(value, size);
    size = nextSize;
  }

  return size === buffer.byteLength ? buffer : buffer.slice(0, size);
}

export async function readStreamBytes(
  body: BoundedStreamSource | null,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (body === null) return null;
  const reader = body.getReader();

  try {
    return await readBoundedBytes(reader, limit);
  } finally {
    reader.releaseLock();
  }
}

export async function readStreamText(
  body: BoundedStreamSource | null,
  limit: number,
  decoder = new TextDecoder(),
): Promise<string | null> {
  if (body === null) return null;
  const reader = body.getReader();

  try {
    const text = await readBoundedText(reader, limit, decoder);

    if (text === null) await reader.cancel();

    return text;
  } finally {
    reader.releaseLock();
  }
}
