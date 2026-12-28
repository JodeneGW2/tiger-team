import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export async function loadPublicFeed<T>(feed: { readonly path: string; readonly schema: Schema.Decoder<T> }): Promise<Option.Option<T>> {
  try {
    const response = await fetch(feed.path, { headers: { Accept: "application/json" } });

    if (!response.ok) return Option.none();

    return Schema.decodeUnknownOption(feed.schema)(await response.json());
  } catch {
    return Option.none();
  }
}
