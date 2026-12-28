import * as Schema from "effect/Schema";

export const toError = (cause: unknown): Error => cause instanceof Error ? cause : new Error("Call failed", { cause });

const databaseFailureClasses = [
  ["locked", /database is locked|SQLITE_LOCKED/iu],
  ["busy", /SQLITE_BUSY/iu],
  ["constraint", /SQLITE_CONSTRAINT/iu],
  ["overloaded", /D1 DB is overloaded/iu],
  ["limit", /exceeded (?:its|D1's)[^.]*limit|maximum DB size/iu],
  ["timeout", /timeout|timed out/iu],
  ["reset", /object to be reset|D1 DB reset|SQLITE_IOERR/iu],
  ["network", /network connection lost|connection (?:closed|reset)|disconnected|transient issue on remote node/iu],
  ["internal", /D1_ERROR: internal error/iu],
  ["schema", /no such (?:table|column)|D1_COLUMN_NOTFOUND/iu],
] as const;

function databaseFailureClass(message: string): string {
  return databaseFailureClasses.find(([, pattern]) => pattern.test(message))?.[0] ?? "other";
}

function classifyFailureWith(
  cause: unknown,
  seen: Set<Error>,
  extra?: (cause: unknown) => string | undefined,
): string {
  const matched = extra?.(cause);

  if (matched !== undefined) return matched;

  if (Schema.isSchemaError(cause)) return "invalid_data";

  if (!(cause instanceof Error)) return "unknown";

  if (seen.has(cause)) return "unknown";
  seen.add(cause);

  if (cause.name === "TimeoutError" || cause.name === "AbortError") return "timeout";

  const feedStatus = /^Patchbot feed request failed: ([1-5]\d{2})$/u.exec(cause.message)?.[1];

  if (feedStatus) return `feed_http_${feedStatus}`;

  if (/^Patchbot received invalid XML$/u.test(cause.message)) return "feed_invalid_xml";

  if (/^Patchbot received (?:invalid data|an invalid Forever item)$/u.test(cause.message)) return "feed_invalid_data";

  if (/^Patchbot (?:feed exceeded the size limit|received an empty response)$/u.test(cause.message)) return "feed_body";

  if (/too many subrequests/iu.test(cause.message)) return "subrequest_limit";

  if (/too many (?:open|concurrent)|connection limit/iu.test(cause.message)) return "connection_limit";

  if (/D1_ERROR|SQLITE_|database is locked/iu.test(cause.message)) return `database:${databaseFailureClass(cause.message)}`;

  if (/network|fetch failed|connection (?:closed|reset)|disconnected/iu.test(cause.message)) return "network";

  if (cause.message === "Auction house storage failed for 3 hours") return "storage";

  return cause.cause === undefined ? "unknown" : classifyFailureWith(cause.cause, seen, extra);
}

export function classifyFailure(
  cause: unknown,
  extra?: (cause: unknown) => string | undefined,
): string {
  try {
    return classifyFailureWith(cause, new Set(), extra);
  } catch {
    return "unknown";
  }
}
