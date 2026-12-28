export const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

async function deflate(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate-raw"));

  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function zip(entries: Readonly<Record<string, string>>, method = 8): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;

  for (const [name, text] of Object.entries(entries)) {
    const raw = bytes(text);
    const data = method === 8 ? await deflate(raw) : raw;
    const nameBytes = bytes(name);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(8, method, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, raw.length, true);
    view.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);

    const entry = new Uint8Array(46 + nameBytes.length);
    const header = new DataView(entry.buffer);
    header.setUint32(0, 0x02014b50, true);
    header.setUint16(10, method, true);
    header.setUint32(20, data.length, true);
    header.setUint32(24, raw.length, true);
    header.setUint16(28, nameBytes.length, true);
    header.setUint32(42, offset, true);
    entry.set(nameBytes, 46);
    parts.push(local);
    central.push(entry);
    offset += local.length;
  }

  const directory = central.reduce((total, item) => total + item.length, 0);
  const end = new Uint8Array(22);
  const tail = new DataView(end.buffer);
  tail.setUint32(0, 0x06054b50, true);
  tail.setUint16(10, central.length, true);
  tail.setUint32(12, directory, true);
  tail.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((total, item) => total + item.length, 0));
  let at = 0;

  for (const item of all) {
    out.set(item, at);
    at += item.length;
  }

  return out;
}
