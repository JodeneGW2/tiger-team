type Field = string | number | boolean | null | readonly string[] | undefined;

export function given<T extends Readonly<Record<string, Field>>>(fields: T): { readonly [K in keyof T]?: Exclude<T[K], undefined> } {
  // SAFETY: each kept entry keeps its own key and a value that the mapped type allows. Only `undefined` entries are removed.
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as { readonly [K in keyof T]?: Exclude<T[K], undefined> };
}
