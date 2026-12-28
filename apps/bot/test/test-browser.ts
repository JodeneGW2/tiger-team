export type SiteHandler = (request: Request) => Promise<Response | null>;

export type NavigationSource = "same-site" | "cross-site";

export interface RequestOptions {
  readonly headers?: HeadersInit | undefined;
}

export interface NavigateOptions extends RequestOptions {
  readonly from?: NavigationSource;
}

type SameSite = "strict" | "lax" | "none";

interface StoredCookie {
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: SameSite;
}

interface SentRequest {
  readonly method: string;
  readonly body: string | null;
  readonly contentType: string | null;
}

interface Page {
  readonly url: URL;
  readonly html: string;
  readonly policy: string;
}

interface PageForm {
  readonly action: string;
  readonly method: string;
  readonly hidden: URLSearchParams;
}

const REFERRER_POLICIES = ["no-referrer", "no-referrer-when-downgrade", "same-origin", "origin", "strict-origin", "origin-when-cross-origin", "strict-origin-when-cross-origin", "unsafe-url"];

const REDIRECTS = [301, 302, 303, 307, 308];

function attribute(tag: string, name: string): string | null {
  return new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "iu").exec(tag)?.[1] ?? null;
}

function decodeEntities(value: string): string {
  return value.replaceAll("&quot;", "\"").replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function lastPolicy(value: string): string | undefined {
  return value.split(",").map(part => part.trim().toLowerCase()).filter(part => REFERRER_POLICIES.includes(part)).at(-1);
}

function pagePolicy(header: string | null, html: string): string {
  const fromMeta = (html.match(/<meta\b[^>]*>/giu) ?? []).flatMap(tag => (attribute(tag, "name")?.toLowerCase() === "referrer" ? [lastPolicy(attribute(tag, "content") ?? "")] : [])).at(-1);

  return fromMeta ?? lastPolicy(header ?? "") ?? "strict-origin-when-cross-origin";
}

function pageForms(html: string): PageForm[] {
  return [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/giu)].map(([, formTag = "", inner = ""]) => {
    const hidden = new URLSearchParams();

    for (const input of inner.matchAll(/<input\b[^>]*>/giu)) {
      const name = attribute(input[0], "name");

      if (attribute(input[0], "type")?.toLowerCase() === "hidden" && name !== null) hidden.append(decodeEntities(name), decodeEntities(attribute(input[0], "value") ?? ""));
    }

    return { action: decodeEntities(attribute(formTag, "action") ?? ""), method: (attribute(formTag, "method") ?? "get").toLowerCase(), hidden };
  });
}

function setFields(fields: Readonly<Record<string, string | null>>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).flatMap(([name, value]) => (value === null ? [] : [[name, value]])));
}

function formBody(pageFields: URLSearchParams | null, fields: Readonly<Record<string, string | null>>): string {
  const body = new URLSearchParams(pageFields ?? []);

  for (const [name, value] of Object.entries(fields)) {
    if (value === null) body.delete(name);
    else body.set(name, value);
  }

  return body.toString();
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  return requestPath === cookiePath || (requestPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/"));
}

function defaultPath(requestPath: string): string {
  const slash = requestPath.lastIndexOf("/");

  return slash <= 0 ? "/" : requestPath.slice(0, slash);
}

function sameSiteOf(value: string | undefined): SameSite {
  const lower = value?.toLowerCase();

  return lower === "strict" || lower === "none" ? lower : "lax";
}

function refererFor(policy: string, page: URL): string | null {
  if (policy === "no-referrer") return null;

  return policy === "origin" || policy === "strict-origin" ? `${page.origin}/` : `${page.origin}${page.pathname}${page.search}`;
}

export function testBrowser(handler: SiteHandler, siteOrigin: string) {
  const site = new URL(siteOrigin).origin;
  const jar = new Map<string, StoredCookie>();
  const sent: Request[] = [];
  let page: Page | null = null;
  let lastUrl = new URL(site);
  let last: SentRequest = { method: "GET", body: null, contentType: null };

  function store(line: string, requestUrl: URL): void {
    const [pair = "", ...attributes] = line.split(";").map(part => part.trim());
    const equals = pair.indexOf("=");
    const name = pair.slice(0, equals);
    const value = pair.slice(equals + 1);
    const setting = (key: string) => attributes.find(item => item.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
    const given = setting("path");
    const path = given?.startsWith("/") === true ? given : defaultPath(requestUrl.pathname);
    const maxAge = setting("max-age");

    if (equals < 1) return;

    if (maxAge !== undefined && Number(maxAge) <= 0) {
      jar.delete(`${name} ${path}`);

      return;
    }

    const secure = attributes.some(item => item.toLowerCase() === "secure");
    const sameSite = sameSiteOf(setting("samesite"));

    if (sameSite === "none" && !secure) return;
    jar.set(`${name} ${path}`, { name, value, path, secure, httpOnly: attributes.some(item => item.toLowerCase() === "httponly"), sameSite });
  }

  function cookieHeader(path: string, from: NavigationSource = "same-site"): string {
    const url = new URL(path, site);

    return [...jar.values()]
      .filter(cookie => pathMatches(url.pathname, cookie.path) && (!cookie.secure || url.protocol === "https:") && (cookie.sameSite !== "strict" || from === "same-site"))
      .toSorted((a, b) => b.path.length - a.path.length)
      .map(cookie => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }

  function browserHeaders(url: URL, method: string, mode: "navigate" | "cors", from: NavigationSource): Headers {
    const headers = new Headers();
    const cookie = cookieHeader(url.pathname, from);
    const policy = page?.policy ?? "strict-origin-when-cross-origin";
    const referer = page !== null && from === "same-site" ? refererFor(policy, page.url) : null;

    if (cookie !== "") headers.set("Cookie", cookie);

    if (referer !== null) headers.set("Referer", referer);

    if (method !== "GET" && method !== "HEAD") headers.set("Origin", mode === "navigate" && policy === "no-referrer" ? "null" : site);

    return headers;
  }

  async function send(url: URL, init: RequestInit, mode: "navigate" | "cors", from: NavigationSource, body: string | null = null): Promise<Response | null> {
    const method = init.method ?? "GET";
    const headers = browserHeaders(url, method, mode, from);

    for (const [name, value] of new Headers(init.headers)) headers.set(name, value);

    if (url.origin !== site) throw new Error(`The test browser serves ${site} only, not ${url.origin}`);
    const request = new Request(url, { ...init, method, headers, body });
    const response = await handler(request);

    sent.push(request);
    lastUrl = url;
    last = { method, body, contentType: headers.get("Content-Type") };

    if (response === null) return null;

    for (const line of response.headers.getSetCookie()) store(line, url);

    if (mode === "navigate" && !REDIRECTS.includes(response.status) && (response.headers.get("Content-Type") ?? "").includes("text/html")) {
      const html = await response.clone().text();

      page = { url, html, policy: pagePolicy(response.headers.get("Referrer-Policy"), html) };
    }

    return response;
  }

  function form(action: string, fields: Readonly<Record<string, string>> = {}): URLSearchParams | null {
    const target = new URL(action, page?.url ?? site).href;
    const selecting = Object.entries(fields).filter(([name]) => !name.startsWith("_"));
    let best: { readonly hidden: URLSearchParams; readonly equal: number } | null = null;

    for (const candidate of pageForms(page?.html ?? "")) {
      const present = selecting.filter(([name]) => candidate.hidden.has(name));
      const equal = present.filter(([name, value]) => candidate.hidden.get(name) === value).length;

      if (candidate.method === "post" && new URL(candidate.action, page?.url ?? site).href === target && equal === present.length && (best === null || equal > best.equal)) best = { hidden: candidate.hidden, equal };
    }

    return best === null ? null : best.hidden;
  }

  function post(action: string, body: string, options: RequestOptions): Promise<Response | null> {
    if (page === null) throw new Error("A form post needs a page: navigate first");
    const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });

    for (const [name, value] of new Headers(options.headers)) headers.set(name, value);

    return send(new URL(action, page.url), { method: "POST", headers }, "navigate", "same-site", body);
  }

  return {
    sent,
    get page(): Page | null { return page; },
    cookieHeader,
    cookieValue(name: string, path: string): string | null {
      return cookieHeader(path).split("; ").map(pair => pair.split("=")).find(([key]) => key === name)?.[1] ?? null;
    },
    storeCookie(line: string, path = "/") { store(line, new URL(path, site)); },
    cookie(name: string, path: string): StoredCookie | null {
      return jar.get(`${name} ${path}`) ?? null;
    },
    form,
    navigate(path: string, options: NavigateOptions = {}) {
      return send(new URL(path, lastUrl), { headers: new Headers(options.headers) }, "navigate", options.from ?? "same-site");
    },
    follow(response: Response | null, options: NavigateOptions = {}) {
      const location = response?.headers.get("Location");

      if (response === null || !REDIRECTS.includes(response.status) || location === null || location === undefined) throw new Error("The response is not a redirect");
      const headers = new Headers(options.headers);

      if ((response.status === 307 || response.status === 308) && last.method !== "GET" && last.method !== "HEAD") {
        if (last.contentType !== null && !headers.has("Content-Type")) headers.set("Content-Type", last.contentType);

        return send(new URL(location, lastUrl), { method: last.method, headers }, "navigate", options.from ?? "same-site", last.body);
      }

      return send(new URL(location, lastUrl), { headers }, "navigate", options.from ?? "same-site");
    },
    submitForm(action: string, fields: Readonly<Record<string, string | null>> = {}, options: RequestOptions = {}) {
      return post(action, formBody(form(action, setFields(fields)), fields), options);
    },
    submitBody(action: string, body: string, options: RequestOptions = {}) {
      return post(action, body, options);
    },
    fetchFromPage(path: string, init: RequestInit = {}) {
      return send(new URL(path, page?.url ?? site), init, "cors", "same-site");
    },
  };
}
