import { readFileSync } from "node:fs";

const read = (name: string): string => readFileSync(new URL(`fixtures/google-sheets/${name}`, import.meta.url), "utf8");

export const RESTO_ID = "1mI5ObLHsXOSBxT_Oo_KmpJZn0pqP_FuCylweV4w9AO0";

export const ROGUE_ID = "1NWKnSmYseruEUb06wOYbWHS6IxriHNd7E2fkBRBXxLY";

export const SAMPLE_ID = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";

export const RESTO_HTMLVIEW = read("resto-htmlview.html");

export const ROGUE_HTMLVIEW = read("rogue-htmlview.html");

export const SAMPLE_HTMLVIEW = read("sample-htmlview.html");

export const CALCULATOR_CSV = read("resto-calculator.csv");

export const FIRST_TAB_CSV = read("resto-first-tab.csv");

export const SAMPLE_CSV = read("sample-class-data.csv");

export const CALCULATOR_GID = "844547072";

export const HOW_TO_USE_GID = "174857548";

export interface SheetData {
  readonly htmlview: string;
  readonly tabs: Readonly<Record<string, string>>;
  readonly first: string;
}

export const SHEETS = {
  [RESTO_ID]: {
    htmlview: RESTO_HTMLVIEW,
    first: FIRST_TAB_CSV,
    tabs: { [HOW_TO_USE_GID]: FIRST_TAB_CSV, [CALCULATOR_GID]: CALCULATOR_CSV, 671886441: "Slot,Item,Score\nHead,Cowl of Winter,12\nChest,Robe of Frost,15\nLegs,Pants of Dawn,11\nFeet,Boots of Dusk,9", 492133548: "Upgrade,Gain\nBracers,3.1\nBelt,2.4", 349932910: "Version,Change\n1.4.4,Fixed trinkets", 162766159: "Stat,Weight\nIntellect,1\nSpirit,0.4", 1339316227: "Spell,Rank\nRejuvenation,11" },
  },
  [ROGUE_ID]: { htmlview: ROGUE_HTMLVIEW, first: "Hit,Crit\n8,30", tabs: { 0: "Hit,Crit\n8,30", 225888079: "List\nHuman\nOrc" } },
  [SAMPLE_ID]: { htmlview: SAMPLE_HTMLVIEW, first: SAMPLE_CSV, tabs: { 0: SAMPLE_CSV } },
} satisfies Readonly<Record<string, SheetData>>;

export interface FakeCall {
  readonly url: URL;
  readonly redirect: RequestRedirect | undefined;
  readonly credentials: boolean;
}

export interface FakeGoogle {
  readonly transport: typeof fetch;
  readonly calls: FakeCall[];
}

const html = (body: string, status = 200): Response => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

export function fakeGoogle(sheets: Readonly<Record<string, SheetData>> = SHEETS): FakeGoogle {
  const calls: FakeCall[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url, redirect: init?.redirect, credentials: headers.has("cookie") || headers.has("authorization") });

    if (url.hostname.endsWith(".googleusercontent.com")) {
      const sheet = sheets[url.pathname.split("/").at(-1) ?? ""];
      const gid = url.searchParams.get("gid");
      const csv = sheet === undefined ? undefined : gid === null ? sheet.first : sheet.tabs[gid];

      return csv === undefined ? html("<!DOCTYPE html><html>Bad request</html>", 400) : new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8" } });
    }

    const match = /^\/spreadsheets\/d\/([\w-]+)\/(htmlview|export)$/u.exec(url.pathname);
    const sheet = sheets[match?.[1] ?? ""];

    if (url.hostname !== "docs.google.com" || match === null || sheet === undefined) return html("<!DOCTYPE html><html>Not found</html>", 404);

    if (match[2] === "htmlview") return html(sheet.htmlview);

    return new Response(null, { status: 307, headers: { location: `https://doc-0o-2s-sheets.googleusercontent.com/export/abc/${match[1]}?${url.searchParams.toString()}` } });
  };

  return { transport, calls };
}

export function fixedGoogle(respond: (url: URL) => Response): FakeGoogle {
  const calls: FakeCall[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, redirect: init?.redirect, credentials: new Headers(init?.headers).has("cookie") });

    return respond(url);
  };

  return { calls, transport };
}
