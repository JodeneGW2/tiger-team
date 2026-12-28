export function stageNotReady(path: string, response: Pick<Response, "status" | "headers">): boolean {
  if (path === "/interactions") return response.status === 404 || response.status === 401;

  if (path.startsWith("/__e2e/")) return response.status === 404;

  return path === "/public/roster.json" && response.status < 500 && !(response.headers.get("content-type") ?? "").startsWith("application/json");
}
