export class MemoryAuctionBucket {
  readonly objects = new Map<string, { data: Uint8Array; uploaded: Date }>();
  now = Date.now();
  gets = 0;
  puts = 0;
  failAt = 0;
  onPut?: () => void;

  async put(key: string, data: Uint8Array) {
    if (++this.puts === this.failAt) throw new Error("fixture write failed");
    this.onPut?.();
    this.objects.set(key, { data, uploaded: new Date(this.now) });
  }

  async get(key: string, options?: { range: { offset: number; length: number } }) {
    this.gets++;
    const object = this.objects.get(key);

    if (!object) return null;
    const range = options?.range;
    const data = range ? object.data.subarray(range.offset, range.offset + range.length) : object.data;

    return { async arrayBuffer() { return Uint8Array.from(data).buffer; } };
  }

  async list(options: { prefix: string; limit: number }) {
    return { objects: [...this.objects.entries()].sort(([left], [right]) => left.localeCompare(right)).filter(([key]) => key.startsWith(options.prefix)).slice(0, options.limit).map(([key, object]) => ({ key, uploaded: object.uploaded })) };
  }

  async delete(keys: string[]) {
    for (const key of keys) this.objects.delete(key);
  }
}
