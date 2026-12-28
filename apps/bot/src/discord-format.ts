export const FIELD_LIMIT = 1_024;

export const POST_LIMIT = 1_900;

export function paginate(units: readonly string[], max: number): string[] {
  const pages: string[] = [];
  let page = "";

  for (const unit of units) {
    for (let start = 0; start === 0 || start < unit.length; start += max) {
      const chunk = unit.slice(start, start + max);

      if (page === "") page = chunk;
      else if (page.length + 1 + chunk.length <= max) page += `\n${chunk}`;
      else {
        pages.push(page);
        page = chunk;
      }
    }
  }

  if (page !== "") pages.push(page);

  return pages;
}

export function splitPost(text: string, limit: number = POST_LIMIT): string[] {
  return paginate(text.split("\n"), limit);
}

function moreLine(count: number, unit?: string): string {
  return unit === undefined ? `+${count} more` : `+${count} more ${unit}${count === 1 ? "" : "s"}`;
}

export function fitCount(rows: readonly string[], limit: number, separator = "\n", unit?: string): number {
  if (rows.join(separator).length <= limit) return rows.length;
  let used = 0;
  let kept = 0;

  for (const row of rows) {
    const next = used + (kept === 0 ? 0 : separator.length) + row.length;

    if (next + (unit === undefined ? 1 : 2) + moreLine(rows.length - kept - 1, unit).length > limit) break;
    used = next;
    kept += 1;
  }

  return kept;
}

export function fitRows(rows: readonly string[], limit: number, separator = "\n", unit?: string): string {
  const kept = fitCount(rows, limit, separator, unit);
  const text = rows.slice(0, kept).join(separator);
  const left = rows.length - kept;

  if (left === 0) return text;

  const more = moreLine(left, unit);

  return kept === 0 ? more : [text, more].join(unit === undefined ? "\n" : "\n\n");
}

export function section(title: string, rows: readonly string[]): string {
  return `**${title}**\n${rows.join("\n")}`;
}

export function bullets(rows: readonly string[]): string[] {
  return rows.map(row => `• ${row}`);
}
