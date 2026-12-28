import { Temporal } from "@js-temporal/polyfill";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const MONTH = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;

const DAY = String.raw`(\d{1,2})(?:st|nd|rd|th)?`;

const YEAR = String.raw`(?:,?\s+(\d{4}))?`;

const JOIN = String.raw`\s*(?:-|–|—|to|through|thru|until|till)\s*`;

const NAMED = new RegExp(String.raw`\b${MONTH}\s+${DAY}\b${YEAR}`, "iu");

const SAME_MONTH_RANGE = new RegExp(String.raw`\b${MONTH}\s+${DAY}${JOIN}${DAY}\b(?!\s*/)${YEAR}`, "iu");

const NUMERIC = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/gu;

export const AWAY_REASONS = ["work", "family", "travel", "other"] as const;

export type AwayReason = typeof AWAY_REASONS[number];

export interface AwayDates {
  readonly from: string;
  readonly to: string;
  readonly reasonClass: AwayReason;
}

function monthNumber(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}

interface FoundDate {
  readonly date: Temporal.PlainDate;
  readonly fixed: boolean;
}

function dateFrom(month: number, day: number, year: string | undefined, today: Temporal.PlainDate): FoundDate | null {
  try {
    return { date: Temporal.PlainDate.from({ year: year === undefined ? today.year : Number(year), month, day }, { overflow: "reject" }), fixed: year !== undefined };
  } catch {
    return null;
  }
}

function explicitDates(text: string, today: Temporal.PlainDate): FoundDate[] {
  const found: { readonly index: number; readonly date: FoundDate }[] = [];
  const named = new RegExp(NAMED.source, "giu");

  for (const match of text.matchAll(named)) {
    const date = dateFrom(monthNumber(match[1] ?? ""), Number(match[2]), match[3], today);

    if (date !== null) found.push({ index: match.index, date });
  }

  for (const match of text.matchAll(NUMERIC)) {
    const date = dateFrom(Number(match[1]), Number(match[2]), match[3], today);

    if (date !== null) found.push({ index: match.index, date });
  }

  return found.sort((left, right) => left.index - right.index).map(entry => entry.date);
}

export const reasonWords = [
  ["work", /\b(?:work|job|shift|business|conference|office|overtime|on[- ]call|deadline)\b/iu],
  ["travel", /\b(?:travel(?:ing|ling)?|trip|vacation|holiday|flight|flying|cruise|camping|road ?trip|out of town)\b/iu],
  ["family", /\b(?:family|kids?|child(?:ren)?|son|daughter|wife|husband|partner|mom|dad|wedding|birthday|baby|parents?|funeral)\b/iu],
] as const;

function awayReason(text: string): AwayReason {
  return reasonWords.find(([, pattern]) => pattern.test(text))?.[0] ?? "other";
}

function inYear(first: FoundDate, last: FoundDate, today: Temporal.PlainDate): readonly [string, string] {
  let from = first.date;
  let to = last.date;

  if (!last.fixed && Temporal.PlainDate.compare(to, from) < 0) to = to.add({ years: 1 });

  if (!first.fixed && !last.fixed && Temporal.PlainDate.compare(to, today) < 0) {
    from = from.add({ years: 1 });
    to = to.add({ years: 1 });
  }

  return [from.toString(), to.toString()];
}

export function parseAwayDates(text: string, today: Temporal.PlainDate): AwayDates | null {
  const reasonClass = awayReason(text);
  const sameMonth = SAME_MONTH_RANGE.exec(text);

  if (sameMonth !== null) {
    const month = monthNumber(sameMonth[1] ?? "");
    const first = dateFrom(month, Number(sameMonth[2]), sameMonth[4], today);
    const last = dateFrom(month, Number(sameMonth[3]), sameMonth[4], today);

    if (first !== null && last !== null && Temporal.PlainDate.compare(first.date, last.date) <= 0) {
      const [from = "", to = ""] = inYear(first, last, today);

      return { from, to, reasonClass };
    }
  }

  const dates = explicitDates(text, today);
  const first = dates[0];

  if (first === undefined || dates.length > 2) return null;
  const [from = "", to = ""] = inYear(first, dates[1] ?? first, today);

  return { from, to, reasonClass };
}
