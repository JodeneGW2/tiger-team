export async function readBoundedText(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">,
  limit: number,
  decoder: TextDecoder,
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
