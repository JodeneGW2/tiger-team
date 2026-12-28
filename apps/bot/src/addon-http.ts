export function reply<Value>(value: Value, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } });
}

export function refusal(error: string, status: number): Response {
  return reply({ error }, status);
}

export function limited(seconds: number): Response {
  const response = refusal("too_many_requests", 429);

  response.headers.set("Retry-After", String(seconds));

  return response;
}

export function etagMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;

  for (const part of header.split(",")) {
    const token = part.trim();

    if (token === "*" || token === etag || token === `W/${etag}`) return true;
  }

  return false;
}

export function bearer(request: Request): string | null {
  return /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.get("Authorization") ?? "")?.[1] ?? null;
}
