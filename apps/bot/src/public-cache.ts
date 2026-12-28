export const RELEASE_HEADER = "X-Release-Id";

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
