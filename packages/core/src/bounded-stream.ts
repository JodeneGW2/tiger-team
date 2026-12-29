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
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const chunk = await reader.read();

    if (chunk.done) break;
    size += chunk.value.byteLength;

    if (size > limit) {
      await reader.cancel().catch(() => undefined);

      return null;
    }

    chunks.push(chunk.value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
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

    if (text === null) await reader.cancel().catch(() => undefined);

    return text;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
