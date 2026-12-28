import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { findLeaseLost } from "./capabilities/lease.ts";
import { REPLY_LIMIT_BYTES } from "./capabilities/look.ts";
import { isWarcraftLogsHost, isWarcraftLogsUrl } from "./capabilities/warcraftlogs-policy.ts";
import { IMAGE_FETCH_TIMEOUT_MS, IMAGE_LIMIT_BYTES } from "./image-check.ts";

export interface LinkBrowser {
  quickAction(action: "markdown", options: {
    readonly url: string;
    readonly browser: "kitesurf";
    readonly rejectRequestPattern: string[];
    readonly gotoOptions: { readonly timeout: number; readonly waitUntil: "domcontentloaded" };
  }): Promise<Response>;
}

const GOTO_TIMEOUT_MS = 10_000;

export const LINK_DEADLINE_MS = 12_000;

const READ_TIMEOUT_MS = LINK_DEADLINE_MS;

const TITLE_LIMIT = 200;

const PAGE_TEXT_LIMIT = 16_000;

const URL_LIMIT = 2_000;

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/u;

const LOCAL_HOST = /(?:^localhost|\.(?:local|localhost|internal|lan|home|corp|intranet|arpa))$/u;

export function publicUrl(raw: string): URL | null {
  if (raw.length > URL_LIMIT) return null;

  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/\.$/u, "");

    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || !HOST.test(host) || LOCAL_HOST.test(host)) return null;
    url.hash = "";

    return url;
  } catch { return null; }
}

const IMAGE_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net", "i.imgur.com"]);

export function looksLikeImage(url: URL): boolean {
  return IMAGE_HOSTS.has(url.hostname) || /\.(?:png|jpe?g|webp|gif)$/iu.test(url.pathname);
}

const optionalText = Schema.optional(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const hopHeaders = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Undefined]).pipe(Schema.catchDecoding(() => Effect.succeedSome(undefined))));

const markdownReply = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.String,
  meta: Schema.optional(looseStruct({
    title: optionalText,
    finalUrl: optionalText,
    redirectChain: Schema.optional(Schema.Array(looseStruct({
      url: optionalText,
      headers: Schema.optional(hopHeaders).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
    }))).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
  })).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
});

const decodeMarkdownReplyOption = Schema.decodeUnknownOption(markdownReply);

export interface PageExtract {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly nextOffset?: number;
}

export type LinkResult =
  | { readonly kind: "page"; readonly page: PageExtract }
  | { readonly kind: "warcraftlogs" }
  | { readonly kind: "failed" };

export function clean(text: string, limit: number): string {
  return text.replace(/\p{Cc}/gu, char => char === "\n" ? char : " ").replace(/[^\S\n]+/gu, " ").replace(/\n{3,}/gu, "\n\n").trim().slice(0, limit).replace(/\p{Cs}/gu, "");
}

export function pageSection(url: string, title: string, raw: string, offset: number): LinkResult {
  const markdown = clean(raw, REPLY_LIMIT_BYTES);
  const text = markdown.slice(offset, offset + PAGE_TEXT_LIMIT).replace(/[\ud800-\udbff]$/u, "");

  if (text === "") return { kind: "failed" };
  const page = { url, title: clean(title, TITLE_LIMIT), text };
  const nextOffset = offset + text.length;

  return { kind: "page", page: nextOffset < markdown.length ? { ...page, nextOffset } : page };
}

export async function readCapped(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const chunk = await reader.read();

    if (chunk.done) break;
    size += chunk.value.byteLength;

    if (size > limit) {
      await reader.cancel().catch(() => undefined);

      return null;
    }

    chunks.push(chunk.value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  return bytes;
}

function hopLocation(headers: Readonly<Record<string, string | undefined>> | undefined, base: string): string | null {
  if (headers === undefined) return null;

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "location" || value === undefined || value === "") continue;

    try {
      return new URL(value, base).href;
    } catch {
      return value;
    }
  }

  return null;
}

export async function readLink(browser: LinkBrowser, raw: string, timeoutMs = READ_TIMEOUT_MS, gotoMs = GOTO_TIMEOUT_MS, offset = 0): Promise<LinkResult> {
  if (isWarcraftLogsUrl(raw)) return { kind: "warcraftlogs" };
  const url = publicUrl(raw);

  if (url === null) return { kind: "failed" };
  const failed: LinkResult = { kind: "failed" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let expired = false;

  const work = async (): Promise<LinkResult> => {
    const response = await browser.quickAction("markdown", {
      url: url.href,
      browser: "kitesurf",
      rejectRequestPattern: [String.raw`^https?://(?:[^/?#]*@)?(?:[^/?#:@]+\.)?warcraftlogs\.com\.*(?::[0-9]+)?(?:[/?#]|$)`],
      gotoOptions: { timeout: gotoMs, waitUntil: "domcontentloaded" },
    });

    reader = response.body?.getReader();

    if (expired || !response.ok || reader === undefined) {
      await reader?.cancel().catch(() => undefined);

      return failed;
    }

    const bytes = await readCapped(reader, REPLY_LIMIT_BYTES);

    if (bytes === null || expired) return failed;
    const parsed = decodeMarkdownReplyOption(JSON.parse(new TextDecoder().decode(bytes)));

    if (Option.isNone(parsed)) return failed;
    const meta = parsed.value.meta;

    if (meta?.finalUrl !== undefined) {
      if (isWarcraftLogsUrl(meta.finalUrl)) return { kind: "warcraftlogs" };

      if (publicUrl(meta.finalUrl) === null) return failed;
    }

    for (const hop of meta?.redirectChain ?? []) {
      const location = hopLocation(hop.headers, hop.url ?? url.href);

      if (isWarcraftLogsUrl(hop.url) || isWarcraftLogsUrl(location)) return { kind: "warcraftlogs" };

      if (hop.url !== undefined && publicUrl(hop.url) === null) return failed;
    }

    return pageSection(url.href, meta?.title ?? "", parsed.value.result, offset);
  };

  try {
    return await Promise.race([work(), new Promise<LinkResult>(resolve => { timer = setTimeout(() => { expired = true; resolve(failed); }, timeoutMs); })]);
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return failed;
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => undefined);
  }
}

export async function fetchPublicImage(transport: typeof fetch, raw: string, timeoutMs = IMAGE_FETCH_TIMEOUT_MS): Promise<Uint8Array | null> {
  const url = publicUrl(raw);

  if (url === null || isWarcraftLogsHost(url.hostname)) return null;

  try {
    const response = await transport(url.href, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "image/png, image/jpeg, image/webp, image/gif" } });

    if (!response.ok || Number(response.headers.get("content-length") ?? "0") > IMAGE_LIMIT_BYTES) {
      await response.body?.cancel();

      return null;
    }

    const reader = response.body?.getReader();

    if (reader === undefined) return null;

    try { return await readCapped(reader, IMAGE_LIMIT_BYTES); }
    finally { await reader.cancel().catch(() => undefined); }
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return null;
  }
}
