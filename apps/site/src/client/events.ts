export function requestEventsApi(path: string, init: RequestInit): Promise<Response> {
  return fetch(`/events/api/${path}`, init);
}

export function postEventsLogout(csrfToken: string): Promise<Response> {
  return fetch("/events/auth/logout", { method: "POST", headers: { "X-CSRF-Token": csrfToken }, credentials: "same-origin", redirect: "manual" });
}

export function requestReport(id: string): Promise<Response> {
  return fetch(`/events/api/reports/${id}`, { credentials: "same-origin", cache: "no-store" });
}
