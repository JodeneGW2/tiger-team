import { Hex } from "effect/encoding";

export const RELEASE_HEADER = "X-Release-Id";

export const PUBLIC_FEED_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=600";

export function publicReleaseId(releaseId: string | undefined): string {
  return releaseId ?? "local";
}

export function publicCacheKey(origin: string, pathname: string, releaseId: string | undefined): Request {
  return new Request(`${origin}${pathname}?release=${encodeURIComponent(publicReleaseId(releaseId))}`);
}

export function withReleaseId(response: Response, releaseId: string | undefined): Response {
  const headers = new Headers(response.headers);

  headers.set(RELEASE_HEADER, publicReleaseId(releaseId));

  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function weakEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));

  return `W/"${Hex.encode(new Uint8Array(digest))}"`;
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const trimmed = header.trim();

  if (trimmed === "") return false;

  if (trimmed === "*") return true;
  const target = stripWeakPrefix(etag.trim());

  for (const part of trimmed.split(",")) {
    const candidate = part.trim();

    if (/^(?:W\/)?"[^"]*"$/u.test(candidate) && stripWeakPrefix(candidate) === target) return true;
  }

  return false;
}

export function notModifiedResponse(response: Response): Response {
  const headers = new Headers();

  for (const name of ["ETag", "Cache-Control", RELEASE_HEADER, "Vary", "Age"]) {
    const value = response.headers.get(name);

    if (value !== null) headers.set(name, value);
  }

  void response.body?.cancel();

  return new Response(null, { status: 304, headers });
}
