export function discordCall(input: RequestInfo | URL, init?: RequestInit, mask: "marker" | "buttons" = "marker"): string {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  const raw = String(init?.body ?? "");

  const body = mask === "buttons"
    ? raw.replace(/"custom_id":"[^"]+"/gu, '"custom_id":"<id>"')
    : raw.replace(/ \u2060[\u200B\u200C]{64}/gu, "<marker>");

  return `${init?.method} ${url.pathname}${url.search} ${headers.get("authorization")} ${headers.get("content-type")} ${body}`.trimEnd();
}
