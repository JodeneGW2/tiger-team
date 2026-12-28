import { decodeText, fetchGoogleBytes, fetchGoogleExport, fileLabel, unescapeXml, type FileText } from "./file-reader.ts";

export interface SheetTab {
  readonly name: string;
  readonly gid: string;
}

export interface SheetListing {
  readonly title: string | null;
  readonly tabs: readonly SheetTab[];
}

const TAB_LIMIT = 50;

const HTMLVIEW_CAP = 160 * 1024;

const TAB_ITEM = /items\.push\(\{\s*name:\s*"((?:[^"\\]|\\.)*)"[^{}]*?\bgid:\s*"(\d{1,12})"/gu;

const JS_ESCAPE = /\\(?:x([\da-f]{2})|u([\da-f]{4})|u\{([\da-f]{1,6})\}|([\s\S]))/giu;

const JS_SIMPLE = new Map([["n", "\n"], ["t", "\t"], ["r", "\r"]]);

function unescapeLiteral(text: string): string {
  const plain = text.replace(JS_ESCAPE, (_all, byte: string | undefined, unit: string | undefined, point: string | undefined, other: string | undefined) => {
    const hex = byte ?? unit ?? point;

    if (hex === undefined) return JS_SIMPLE.get(other ?? "") ?? other ?? "";
    const code = Number.parseInt(hex, 16);

    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });

  return unescapeXml(plain);
}

const TITLE = /<title>([^<]{1,300})<\/title>/iu;

export function parseSheetTabs(html: string): SheetListing | null {
  const tabs: SheetTab[] = [];
  const seen = new Set<string>();

  for (const match of html.matchAll(TAB_ITEM)) {
    const gid = match[2] ?? "";

    if (seen.has(gid)) continue;
    seen.add(gid);
    tabs.push({ name: fileLabel(unescapeLiteral(match[1] ?? ""), "(unnamed tab)"), gid });

    if (tabs.length >= TAB_LIMIT) break;
  }

  if (tabs.length === 0) return null;
  const raw = TITLE.exec(html)?.[1];
  const title = raw === undefined ? "" : fileLabel(unescapeXml(raw).replace(/\s+-\s+Google (?:Drive|Sheets)$/u, ""), "");

  return { title: title === "" ? null : title, tabs };
}

export interface TabSize {
  readonly rows: number;
  readonly columns: number;
}

export function csvSize(text: string): TabSize {
  let rows = 0;
  let columns = 0;
  let column = 0;
  let filled = 0;
  let quoted = false;
  let full = false;

  const endRow = (): void => {
    if (full) filled = column + 1;
    rows++;
    columns = Math.max(columns, filled);
    column = 0;
    filled = 0;
    full = false;
  };

  for (let at = 0; at < text.length; at++) {
    const char = text[at];

    if (quoted) {
      if (char !== "\"") full = true;
      else if (text[at + 1] === "\"") { full = true; at++; } else quoted = false;
    } else if (char === "\"") quoted = true;
    else if (char === ",") {
      if (full) filled = column + 1;
      column++;
      full = false;
    } else if (char === "\n") endRow();
    else full = true;
  }

  if (text !== "") endRow();

  return { rows, columns };
}

function previewRows(text: string, rows: number, chars: number): string {
  const lines = text.split("\n").filter(line => line.replace(/[\s",]/gu, "") !== "").slice(0, rows).map(line => line.replace(/[\s,]+$/u, "").slice(0, 160));

  return lines.join("\n").slice(0, chars);
}

const exportUrl = (id: string, gid: string | undefined): string => `https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid === undefined ? "" : `&gid=${gid}`}`;

async function fetchListing(transport: typeof fetch, id: string): Promise<SheetListing | null> {
  const page = await fetchGoogleBytes(transport, `https://docs.google.com/spreadsheets/d/${id}/htmlview`, { accept: "text/html", cap: HTMLVIEW_CAP, html: true });

  return page.kind === "bytes" ? parseSheetTabs(new TextDecoder().decode(page.bytes)) : null;
}

const PREVIEW_TABS = 4;

const PREVIEW_ROWS = 3;

const PREVIEW_CHARS = 1_600;

const PREVIEW_BYTES = 8 * 1024;

const PREVIEW_MS = 10_000;

export interface TabChoice extends SheetTab {
  readonly preview: string | undefined;
}

export type SheetRead =
  | { readonly kind: "private" }
  | { readonly kind: "failed" }
  | { readonly kind: "unchecked_name" }
  | {
    readonly kind: "tab";
    readonly title: string | null;
    readonly name: string | null;
    readonly gid: string | null;
    readonly tabs: readonly SheetTab[] | null;
    readonly file: FileText;
    readonly rows: number;
    readonly columns: number;
  }
  | {
    readonly kind: "choose";
    readonly title: string | null;
    readonly nomatch: boolean;
    readonly tabs: readonly TabChoice[];
  };

async function choose(transport: typeof fetch, id: string, listing: SheetListing, nomatch: boolean): Promise<SheetRead> {
  const share = Math.floor(PREVIEW_CHARS / PREVIEW_TABS);

  const previews = await Promise.all(listing.tabs.slice(0, PREVIEW_TABS).map(async tab => {
    const body = await fetchGoogleBytes(transport, exportUrl(id, tab.gid), { accept: "text/csv, text/plain", cap: PREVIEW_BYTES, timeoutMs: PREVIEW_MS });
    const text = body.kind === "bytes" ? decodeText(body.bytes, body.truncated, PREVIEW_BYTES)?.text : undefined;
    const rows = text === undefined ? "" : previewRows(text, PREVIEW_ROWS, share);

    return rows === "" ? undefined : rows;
  }));

  return { kind: "choose", title: listing.title, nomatch, tabs: listing.tabs.map((tab, index) => ({ ...tab, preview: previews[index] })) };
}

async function readTab(transport: typeof fetch, id: string, gid: string | undefined): Promise<{ readonly kind: "text"; readonly file: FileText; readonly rows: number; readonly columns: number } | { readonly kind: "private" | "failed" }> {
  const result = await fetchGoogleExport(transport, { kind: "sheet", url: exportUrl(id, gid) });

  return result.kind === "text" ? { kind: "text", file: result.file, ...csvSize(result.file.text) } : result;
}

export async function readGoogleSheet(transport: typeof fetch, ref: { readonly id: string; readonly gid: string | undefined }, wanted: string | undefined): Promise<SheetRead> {
  const want = wanted?.trim() ?? "";

  const early = want === "" && ref.gid !== undefined ? { gid: ref.gid, read: readTab(transport, ref.id, ref.gid) } : null;
  early?.read.catch(() => undefined);
  const listing = await fetchListing(transport, ref.id);
  const tab = (gid: string | undefined) => early !== null && early.gid === gid ? early.read : readTab(transport, ref.id, gid);

  if (listing === null) {
    if (want !== "" && !/^\d{1,12}$/u.test(want)) {
      const probe = await fetchGoogleBytes(transport, exportUrl(ref.id, ref.gid), { accept: "text/csv, text/plain", cap: 1_024, timeoutMs: PREVIEW_MS });

      return probe.kind === "private" ? probe : { kind: "unchecked_name" };
    }

    const gid = want === "" ? ref.gid : want;
    const read = await tab(gid);

    return read.kind === "text" ? { kind: "tab", title: null, name: null, gid: gid ?? null, tabs: null, file: read.file, rows: read.rows, columns: read.columns } : read;
  }

  const lower = want.toLowerCase();
  const listed = want === "" ? undefined : listing.tabs.find(tab => tab.name.toLowerCase() === lower || tab.gid === want);

  if (want !== "" && listed === undefined) return choose(transport, ref.id, listing, true);
  const linked = ref.gid === undefined ? undefined : listing.tabs.find(tab => tab.gid === ref.gid);
  const only = listing.tabs.length === 1 ? listing.tabs[0] : undefined;
  const target = listed ?? linked ?? only;
  const gid = target?.gid ?? (want === "" ? ref.gid : undefined);

  if (gid === undefined) return choose(transport, ref.id, listing, false);
  const read = await tab(gid);

  if (read.kind !== "text") return target === undefined ? choose(transport, ref.id, listing, true) : read;

  return { kind: "tab", title: listing.title, name: target?.name ?? null, gid, tabs: listing.tabs, file: read.file, rows: read.rows, columns: read.columns };
}
