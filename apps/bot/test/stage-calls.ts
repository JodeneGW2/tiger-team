export function stageCalls<T extends { seq: number; status: number }>(read: (after: number) => Promise<T[]>) {
  let complete: T[] = [];

  return async () => {
    const prefix = complete;
    const rows = await read(prefix.at(-1)?.seq ?? 0);
    const history = prefix.concat(rows);
    const pending = rows.findIndex(row => row.status === 0);
    const end = pending < 0 ? history.length : prefix.length + pending;

    if (end > complete.length) complete = end === history.length ? history : history.slice(0, end);

    return history;
  };
}
