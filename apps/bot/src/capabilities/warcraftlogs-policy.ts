export const WCL_REPORT_CODE = /^[A-Za-z0-9]{8,32}$/u;

const WCL_REPORT_PATH = /^\/reports\/([A-Za-z0-9]{8,32})\/?$/u;

const WCL_QUERY = /(?<![a-z0-9])(?:warcraft\s*[-_.]?\s*logs?|wclogs?|wcl)(?![a-z0-9])|(?:^|[\s(])(?:site|inurl|domain|host):[^\s]*warcraftlogs|\/reports\/[a-z0-9]{8,32}(?![a-z0-9])/iu;

const OFFICIAL_TOOLS = "raid_log_summary, raid_log_fight, raid_log_pull, raid_log_player, raid_log_compare, compare_report, review_player, raid_night_review, wcl_search, or wcl_query";

export const WCL_SEARCH_REFUSAL = `Web search is not allowed for Warcraft Logs data, even if the API fails or denies access. Use the official Warcraft Logs API tools (${OFFICIAL_TOOLS}), or say that the data is unavailable.`;

export function isWarcraftLogsHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/u, "");

  return normalized === "warcraftlogs.com" || normalized.endsWith(".warcraftlogs.com");
}

export function isWarcraftLogsUrl(raw: string | URL | null | undefined): boolean {
  if (raw === null || raw === undefined) return false;

  if (raw instanceof URL) return isWarcraftLogsHost(raw.hostname);

  const trimmed = raw.trim();

  if (trimmed === "") return false;

  try {
    return isWarcraftLogsHost(new URL(trimmed).hostname);
  } catch {
    return false;
  }
}

export function parseWarcraftLogsReportUrl(raw: string): string | null {
  let url: URL;

  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }

  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || !isWarcraftLogsHost(url.hostname)) return null;

  return WCL_REPORT_PATH.exec(url.pathname)?.[1] ?? null;
}

export function parseWarcraftLogsFight(raw: string): number | null | "invalid" {
  const url = new URL(raw);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const fights = [...url.searchParams.getAll("fight"), ...fragment.getAll("fight")];
  const first = fights[0];

  if (first === undefined) return null;

  if (fights.some(value => value !== first)) return "invalid";

  if (first === "last") return null;

  return /^\d{1,4}$/u.test(first) ? Number(first) : "invalid";
}

function normalizeQuery(raw: string): string {
  return raw
    .replace(/%([0-9a-f]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/gu, " ");
}

const LOG_DATA = /\b(?:leaderboards?|(?:raid|boss|dps|hps|damage|healing) rankings?|ranked kills?|kill (?:times?|statistics|rates?)|(?:top|highest) (?:dps|hps)|(?:dps|hps) (?:logs?|stats?|records?)|combat log data)\b/iu;

const LOG_METRIC = /\b(?:parses?|percentiles?)\b/iu;

const SCORE = /\b[0-9][0-9.,]*[km]?\s*(?:dps|hps)\b/iu;

const STRATEGY = /\b(?:strateg(?:y|ies)|mechanics|tactics|walkthrough)\b/iu;

const READING_GUIDE = /\b(?:(?:guide to (?:reading|using|interpreting)|how to (?:read|use|interpret)) (?:warcraft\s*logs|wcl)|(?:warcraft\s*logs|wcl) (?:percentiles?|parses?|reading) guide)\b/iu;

const RANKING = /\b(?:rankings?|ranked|ranks?|leaderboards?|standings?)\b/iu;

function targetsLogData(raw: string): boolean {
  const normalized = normalizeQuery(raw);
  const query = normalized.replace(/<[^>]*>/gu, " ");

  if (LOG_DATA.test(query) || SCORE.test(query) || /warcraftlogs\.com|\/reports\/|\b(?:site|inurl|domain|host):\S*warcraftlogs/iu.test(normalized)) return true;

  if (READING_GUIDE.test(query)) return RANKING.test(query) || /\d/u.test(query);

  return LOG_METRIC.test(query) || WCL_QUERY.test(query) || WCL_QUERY.test(normalized);
}

export function isWarcraftLogsQuery(raw: string, original?: string): boolean {
  if (targetsLogData(raw)) return true;

  if (original === undefined || !targetsLogData(original)) return false;
  const query = normalizeQuery(raw);

  if (RANKING.test(query)) return true;

  if (!STRATEGY.test(original) && !READING_GUIDE.test(original) && !/\bguides?\b/iu.test(original)) return true;

  return !STRATEGY.test(query) && !READING_GUIDE.test(query);
}

export function isWarcraftLogsHit(item: { readonly url: string; readonly title: string; readonly description?: string | undefined }): boolean {
  if (isWarcraftLogsUrl(item.url) || targetsLogData(item.title)) return true;
  const description = normalizeQuery(item.description ?? "");

  if (!READING_GUIDE.test(item.title)) return targetsLogData(description);

  if (RANKING.test(description) || /\d/u.test(description)) return true;

  return targetsLogData(description.replace(/\b(?:how to |learn to )?(?:interpret|read|understand) (?:percentiles?|parses?)\b/giu, ""));
}

export function warcraftLogsLinkRefusal(raw: string): string {
  const code = parseWarcraftLogsReportUrl(raw);
  const fight = code === null ? null : parseWarcraftLogsFight(raw);
  const parsed = code === null ? "" : ` Parsed report code: ${code}${fight === null || fight === "invalid" ? "" : `, fight: ${fight}`}.`;

  return `Warcraft Logs pages and previews cannot be opened or fetched through links, even if the API fails or denies access.${parsed} Keep the link only for citation, and use the official Warcraft Logs API tools (${OFFICIAL_TOOLS}).`;
}
