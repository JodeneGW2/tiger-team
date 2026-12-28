import { WCL_REPORT_CODE } from "./capabilities/warcraftlogs-policy.ts";
import * as Predicate from "effect/Predicate";
import type { WclJson } from "./warcraftlogs-client.ts";

interface Token {
  readonly kind: "string" | "name" | "variable" | "punct" | "other";
  readonly text: string;
  readonly block?: string;
}

const ESCAPES: ReadonlyMap<string, string> = new Map([["\"", "\""], ["\\", "\\"], ["/", "/"], ["b", "\b"], ["f", "\f"], ["n", "\n"], ["r", "\r"], ["t", "\t"]]);

function plainString(text: string, start: number): { readonly end: number; readonly value: string } | null {
  let value = "";

  for (let index = start + 1; index < text.length; index += 1) {
    const char = text.charAt(index);

    if (char === "\"") return { end: index + 1, value };

    if (char === "\n" || char === "\r") return null;

    if (char !== "\\") {
      value += char;
      continue;
    }

    const next = text.charAt(index + 1);
    const simple = ESCAPES.get(next);

    if (simple !== undefined) {
      value += simple;
      index += 1;
      continue;
    }

    if (next !== "u") return null;
    const braced = /^\{([0-9A-Fa-f]{1,6})\}/u.exec(text.slice(index + 2))?.[1];
    const fixed = /^[0-9A-Fa-f]{4}/u.exec(text.slice(index + 2))?.[0];
    const digits = braced ?? fixed;

    if (digits === undefined) return null;
    const point = Number.parseInt(digits, 16);

    if (point > 0x10FFFF) return null;
    value += String.fromCodePoint(point);
    index += 1 + (braced === undefined ? 4 : braced.length + 2);
  }

  return null;
}

function blockString(text: string, start: number): { readonly end: number; readonly value: string } | null {
  let from = start + 3;

  for (;;) {
    const close = text.indexOf("\"\"\"", from);

    if (close === -1) return null;

    if (text.charAt(close - 1) !== "\\") return { end: close + 3, value: text.slice(start + 3, close).replaceAll("\\\"\"\"", "\"\"\"") };
    from = close + 3;
  }
}

function lex(text: string): Token[] | null {
  const tokens: Token[] = [];
  let index = 0;

  while (index < text.length) {
    const char = text.charAt(index);
    const rest = text.slice(index);

    if (/[ \t\r\n,﻿]/u.test(char)) {
      index += 1;
    } else if (char === "#") {
      const end = rest.search(/[\n\r]/u);
      index = end === -1 ? text.length : index + end;
    } else if (char === "\"") {
      const block = rest.startsWith("\"\"\"");
      const found = block ? blockString(text, index) : plainString(text, index);

      if (found === null) return null;
      tokens.push(block ? { kind: "string", text: found.value, block: text.slice(index, found.end) } : { kind: "string", text: found.value });
      index = found.end;
    } else if (char === "$") {
      const name = /^\$([_A-Za-z][_0-9A-Za-z]*)/u.exec(rest)?.[1];

      if (name === undefined) return null;
      tokens.push({ kind: "variable", text: name });
      index += name.length + 1;
    } else if (/[_A-Za-z]/u.test(char)) {
      const name = /^[_0-9A-Za-z]+/u.exec(rest)?.[0] ?? char;
      tokens.push({ kind: "name", text: name });
      index += name.length;
    } else if (rest.startsWith("...")) {
      tokens.push({ kind: "punct", text: "..." });
      index += 3;
    } else if ("{}()[]:!=@&|".includes(char)) {
      tokens.push({ kind: "punct", text: char });
      index += 1;
    } else {
      const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u.exec(rest)?.[0];

      if (number === undefined) return null;
      tokens.push({ kind: "other", text: number });
      index += number.length;
    }
  }

  return tokens;
}

export function queryTokens(text: string): string {
  return JSON.stringify(lex(text) ?? text);
}

const is = (token: Token | undefined, kind: Token["kind"], text: string): boolean => token !== undefined && token.kind === kind && token.text === text;

function afterValue(tokens: readonly Token[], index: number): number {
  const first = tokens[index];

  if (first === undefined) return -1;

  if (first.kind !== "punct" || (first.text !== "[" && first.text !== "{")) return index + 1;
  let depth = 0;

  for (let at = index; at < tokens.length; at += 1) {
    const token = tokens[at];

    if (token?.kind !== "punct") continue;

    if (token.text === "[" || token.text === "{") depth += 1;
    else if ((token.text === "]" || token.text === "}") && (depth -= 1) === 0) return at + 1;
  }

  return -1;
}

function argumentsOf(tokens: readonly Token[], open: number): Map<string, Token> | null {
  const found = new Map<string, Token>();
  let index = open + 1;

  while (!is(tokens[index], "punct", ")")) {
    const name = tokens[index];
    const value = tokens[index + 2];

    if (name?.kind !== "name" || !is(tokens[index + 1], "punct", ":") || value === undefined || found.has(name.text)) return null;
    found.set(name.text, value);
    index = afterValue(tokens, index + 2);

    if (index === -1) return null;
  }

  return found;
}

function defaultsOf(tokens: readonly Token[]): Map<string, string | null> {
  const defaults = new Map<string, string | null>();
  let depth = 0;

  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "punct") continue;

    if (token.text === "{") depth += 1;
    else if (token.text === "}") depth -= 1;
    else if (token.text === "(" && depth === 0) {
      let current: string | null = null;

      for (let at = index + 1; at < tokens.length && !is(tokens[at], "punct", ")"); at += 1) {
        const item = tokens[at];
        const next = tokens[at + 1];

        if (item?.kind === "variable" && is(next, "punct", ":")) current = item.text;
        else if (current !== null && is(item, "punct", "=")) defaults.set(current, next?.kind === "string" ? next.text : null);
      }
    }
  }

  return defaults;
}

const LISTS_PEOPLE: ReadonlySet<string> = new Set([
  "reports", "attendance", "recentReports", "guildData", "characterData", "userData", "progressRaceData",
  "rankings", "ranking", "characterRankings", "fightRankings", "encounterRankings", "zoneRankings", "speedRankings", "guildRankings", "rankedCharacters",
  "character", "characters", "guild", "guilds", "members", "owner", "user", "users", "currentUser", "server", "servers",
]);

const ROOT_FIELDS: ReadonlySet<string> = new Set(["reportData", "gameData", "worldData", "rateLimitData"]);

export type QueryScan = { readonly ok: true; readonly codes: readonly string[] } | { readonly ok: false; readonly message: string };

const refuse = (message: string): QueryScan => ({ ok: false, message });

const UNCLEAR = "I cannot tell which report that query reads. Give the code of each `report` as a plain string, or as a variable that holds a string. Nothing was read.";

const LISTING = "I do not list reports, guilds, characters or rankings. Use wcl_search for report discovery. Give one report code for an event or table query. Nothing was read.";

function rootFields(tokens: readonly Token[]): string[] {
  const names: string[] = [];
  let depth = 0;

  for (const [index, token] of tokens.entries()) {
    if (token.kind === "punct" && token.text === "{") depth += 1;
    else if (token.kind === "punct" && token.text === "}") depth -= 1;
    else if (depth === 1 && token.kind === "name" && !is(tokens[index + 1], "punct", ":") && !is(tokens[index - 1], "punct", "@")) names.push(token.text);
  }

  return names;
}

export function scanQuery(text: string, variables: Readonly<Record<string, WclJson>>): QueryScan {
  const tokens = lex(text);

  if (tokens === null) return refuse("The query text cannot be read. Nothing was read.");

  if (tokens.some(token => (token.kind === "name" && (token.text === "fragment" || token.text.startsWith("__"))) || (token.kind === "punct" && token.text === "..."))) return refuse("Fragments, spreads (`...`) and `__schema` or `__type` are not allowed. Write the fields in the query itself. Nothing was read.");

  if (tokens.some(token => token.kind === "name" && LISTS_PEOPLE.has(token.text))) return refuse(LISTING);

  if (rootFields(tokens).some(name => !ROOT_FIELDS.has(name))) return refuse("A query may start only from `reportData`, `gameData` or `worldData`. Nothing was read.");
  const defaults = defaultsOf(tokens);
  const codes = new Set<string>();

  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "name" || token.text !== "report" || is(tokens[index + 1], "punct", ":")) continue;

    const args = is(tokens[index + 1], "punct", "(") ? argumentsOf(tokens, index + 1) : null;
    const value = args?.get("code");

    if (value === undefined) return refuse(UNCLEAR);
    let given: unknown = value.kind === "string" ? value.text : undefined;

    if (value.kind === "variable") given = Object.hasOwn(variables, value.text) ? variables[value.text] : defaults.get(value.text);

    if (!Predicate.isString(given) || !WCL_REPORT_CODE.test(given)) return refuse(UNCLEAR);
    codes.add(given);
  }

  return { ok: true, codes: [...codes] };
}
