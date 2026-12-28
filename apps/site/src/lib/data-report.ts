import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { strictFields } from "@tiger/core/schema";
import { barScale, dataReportFields, formatCell, isNumber, reportCanvas, rowsMatchColumns, type DataReport } from "@tiger/ui/data-report";

export function barDescription(report: DataReport) {
  if (!barScale(report)) return "";

  if (report.kind === "Leaderboard") return "Bars compare each value with the highest value in the report.";

  if (report.columns[1]?.format === "percent") return "Bars show percentages from 0% to 100%.";

  return "Each share uses the total of all known values in the report.";
}

export function ascending(report: DataReport, index: number, direction: number) {
  const format = report.columns[index]?.format;

  return (format === "text" || format === "date") === (direction === 1);
}

export function visibleRows(report: DataReport, search: string, index: number, direction: number) {
  const query = search.trim().toLowerCase();

  const rows = report.rows.map((row, rank) => ({ row, rank })).filter(({ row }) =>
    !query || row.cells.some((cell, i) => formatCell(cell, report.columns[i]?.format ?? "text").toLowerCase().includes(query)) ||
      row.detail?.toLowerCase().includes(query));

  if (index < 0 || !direction) return rows;
  const sign = ascending(report, index, direction) ? 1 : -1;

  return rows.sort((a, b) => {
    const x = a.row.cells[index], y = b.row.cells[index];

    if (x == null || y == null) return x == null && y == null ? 0 : x == null ? 1 : -1;

    if (report.columns[index]?.format === "date") return sign * (Date.parse(String(x)) - Date.parse(String(y)));

    return sign * (isNumber(x) && isNumber(y) ? x - y : String(x).localeCompare(String(y)));
  });
}

const trimmedAnswer = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1500)), SchemaTransformation.trim()),
);

export const storedReportResponse = Schema.Struct({ ...dataReportFields, answer: Schema.optional(trimmedAnswer) }).check(rowsMatchColumns);

export const reportResponse = Schema.Union([reportCanvas, storedReportResponse]);

const decodeReportCanvas = Schema.decodeUnknownOption(reportCanvas, strictFields);

const decodeStoredReport = Schema.decodeUnknownOption(storedReportResponse);

export const decodeReportResponse = <Input>(input: Input): Option.Option<typeof reportResponse.Type> =>
  Option.orElse(decodeReportCanvas(input), () => decodeStoredReport(input));
