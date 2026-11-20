// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import type { RenderColumnHint } from "../../../shared/render-schemas.js";
import { toRows } from "../../../renderer/views/coerce.js";
import { getRowSetMeta } from "../../../renderer/views/types.js";

/**
 * Code-computed description of a render tool's data shape.
 *
 * This is the only thing a headless host (or the model) sees when the MCP App
 * UI is unavailable, so every number here is either computed from the rows or
 * copied verbatim; nothing is guessed and no SQL is echoed. The function is
 * pure: no I/O, no logging, no clock. It never throws — callers get the legacy
 * "Rendering …" line if anything goes wrong.
 */

export interface SummaryColumn {
  name: string;
  type: string;
}

export interface SummaryView {
  chart_type: string;
  title?: string;
  description?: string;
  column_hints?: Record<string, RenderColumnHint>;
  filters?: unknown[];
  data?: {
    columns?: SummaryColumn[];
    rows?: string[][];
  };
  options?: Record<string, unknown>;
}

const MAX_TEXT = 2_000;
const MAX_TABLE_ROWS = 20;
const MAX_TABLE_COLUMNS = 8;
const MAX_CELL_CHARS = 80;
const MAX_TABLE_CHARS = 4_000;
const MAX_TITLE_CHARS = 100;
const MAX_SERIES = 5;
const MAX_LIST = 8;
const MAX_METER_ROWS = 10;
const MAX_NUMERIC_STATS = 4;

const NUMBER_FORMAT = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
});

type ColumnKind =
  | "quantitative"
  | "temporal"
  | "nominal"
  | "boolean"
  | "ordinal";

interface NumericPoint {
  index: number;
  row: string[];
  value: number;
}

interface SeriesPoint extends NumericPoint {
  xRaw: string;
  xSort: number | string;
  series: string;
}

function cleanText(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) {
    return "";
  }

  const collapsed = String(value).replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }

  // Keep the cap inclusive of the ellipsis.
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function cellText(value: string | undefined): string {
  return cleanText(value, MAX_CELL_CHARS);
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return "";
  }

  return NUMBER_FORMAT.format(value);
}

function toStringOption(
  options: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = options[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toNumber(value: string | undefined): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "null") {
    return undefined;
  }

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseDate(value: string): Date | undefined {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "null") {
    return undefined;
  }

  const date = new Date(trimmed);
  return Number.isNaN(date.valueOf()) ? undefined : date;
}

/** `YYYY-MM-DD` when the parsed time part is midnight, otherwise as-is. */
function formatDateValue(value: string): string {
  const text = cellText(value);
  const date = parseDate(text);
  if (!date) {
    return text;
  }

  const isMidnight =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;

  return isMidnight ? date.toISOString().slice(0, 10) : text;
}

function formatXValue(value: string, kind: ColumnKind | undefined): string {
  if (kind === "temporal") {
    return formatDateValue(value);
  }

  if (kind === "quantitative") {
    const numeric = toNumber(value);
    return numeric === undefined ? cellText(value) : formatNumber(numeric);
  }

  return cellText(value);
}

function xSortValue(
  value: string,
  kind: ColumnKind | undefined,
): number | string {
  if (kind === "temporal") {
    const date = parseDate(value);
    if (date) {
      return date.valueOf();
    }
  }

  if (kind === "quantitative") {
    const numeric = toNumber(value);
    if (numeric !== undefined) {
      return numeric;
    }
  }

  return cellText(value);
}

function compareSortValues(
  a: number | string,
  b: number | string,
  aRaw: string,
  bRaw: string,
): number {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }

  return aRaw.localeCompare(bRaw);
}

function chartLabel(chartType: string): string {
  switch (chartType) {
    case "bar":
      return "Bar chart";
    case "line":
      return "Line chart";
    case "area":
      return "Area chart";
    case "scatter":
      return "Scatter chart";
    case "histogram":
      return "Histogram chart";
    case "box":
      return "Box chart";
    case "heatmap":
      return "Heatmap chart";
    case "pie":
      return "Pie chart";
    case "donut":
      return "Donut chart";
    case "waterfall":
      return "Waterfall chart";
    case "funnel":
      return "Funnel chart";
    case "gauge":
      return "Gauge chart";
    case "state_timeline":
      return "State timeline chart";
    case "table":
      return "Table";
    case "metric":
      return "Metric";
    case "meter":
      return "Meter";
    default: {
      const name = chartType.replace(/_/g, " ").trim();
      if (!name) {
        return "Chart";
      }
      return `${name.charAt(0).toUpperCase()}${name.slice(1)} chart`;
    }
  }
}

function buildHeader(view: SummaryView): string {
  const label = chartLabel(view.chart_type);
  const title = cleanText(view.title, MAX_TITLE_CHARS);
  return title ? `${label} "${title}":` : `${label}:`;
}

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

function rowCountPhrase(
  count: number,
  beforeFilters: boolean,
  singular = "row",
  plural = "rows",
): string {
  const suffix = beforeFilters ? " (before filters)" : "";
  return `${formatNumber(count)} ${pluralize(count, singular, plural)}${suffix}`;
}

function columnNames(view: SummaryView): string[] {
  return (view.data?.columns ?? []).map((column) => column.name);
}

function rowsOf(view: SummaryView): string[][] {
  return view.data?.rows ?? [];
}

function columnIndex(view: SummaryView, name: string): number | undefined {
  const index = (view.data?.columns ?? []).findIndex(
    (column) => column.name === name,
  );
  return index === -1 ? undefined : index;
}

function cellValue(
  view: SummaryView,
  row: string[],
  column: string | undefined,
): string | undefined {
  if (!column) {
    return undefined;
  }

  const index = columnIndex(view, column);
  return index === undefined ? undefined : row[index];
}

function columnKinds(view: SummaryView): Record<string, ColumnKind> {
  try {
    const coerced = toRows(
      (view.data?.columns ?? []).map((column) => ({
        name: column.name,
        type: column.type,
      })),
      rowsOf(view),
      view.column_hints ?? {},
    );
    return (getRowSetMeta(coerced)?.columnTypes ?? {}) as Record<
      string,
      ColumnKind
    >;
  } catch {
    return {};
  }
}

function numericPoints(
  view: SummaryView,
  rows: string[][],
  column: string | undefined,
): NumericPoint[] {
  if (!column) {
    return [];
  }

  const points: NumericPoint[] = [];
  rows.forEach((row, index) => {
    const value = toNumber(cellValue(view, row, column));
    if (value !== undefined) {
      points.push({ index, row, value });
    }
  });
  return points;
}

function numericRange(points: NumericPoint[]): {
  min: NumericPoint;
  max: NumericPoint;
} {
  let min = points[0]!;
  let max = points[0]!;
  points.forEach((point) => {
    if (point.value < min.value) {
      min = point;
    }
    if (point.value > max.value) {
      max = point;
    }
  });
  return { min, max };
}

function distinctValues(
  view: SummaryView,
  rows: string[][],
  column: string | undefined,
): string[] {
  if (!column) {
    return [];
  }

  const seen = new Set<string>();
  rows.forEach((row) => {
    seen.add(cellText(cellValue(view, row, column)));
  });
  return Array.from(seen);
}

function seriesClause(
  view: SummaryView,
  rows: string[][],
  colorColumn: string | undefined,
): string {
  if (!colorColumn) {
    return "";
  }

  const count = distinctValues(view, rows, colorColumn).length;
  return ` in ${formatNumber(count)} ${pluralize(count, "series", "series")} (${colorColumn})`;
}

function noNumericSentence(
  view: SummaryView,
  rows: string[][],
  column: string,
  beforeFilters: boolean,
): string {
  return `${rowCountPhrase(rows.length, beforeFilters)}, no numeric values in ${column}.`;
}

function categoryBody(
  view: SummaryView,
  rows: string[][],
  options: {
    valueColumn: string | undefined;
    categoryColumn: string | undefined;
    seriesColumn?: string | undefined;
    beforeFilters: boolean;
  },
): string {
  const { valueColumn, categoryColumn, seriesColumn, beforeFilters } = options;
  if (!valueColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const points = numericPoints(view, rows, valueColumn);
  if (points.length === 0) {
    return noNumericSentence(view, rows, valueColumn, beforeFilters);
  }

  const { min, max } = numericRange(points);

  const describe = (point: NumericPoint): string => {
    const value = formatNumber(point.value);
    if (!categoryColumn) {
      return value;
    }
    const category = cellText(cellValue(view, point.row, categoryColumn));
    return `${value} (${categoryColumn} = ${category})`;
  };

  return `${valueColumn} ranges from ${describe(min)} to ${describe(max)} across ${rowCountPhrase(rows.length, beforeFilters)}${seriesClause(view, rows, seriesColumn)}.`;
}

function histogramBody(
  view: SummaryView,
  rows: string[][],
  column: string | undefined,
  seriesColumn: string | undefined,
  beforeFilters: boolean,
): string {
  if (!column) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const points = numericPoints(view, rows, column);
  if (points.length === 0) {
    return noNumericSentence(view, rows, column, beforeFilters);
  }

  const { min, max } = numericRange(points);

  return `${column} ranges from ${formatNumber(min.value)} to ${formatNumber(max.value)} across ${rowCountPhrase(rows.length, beforeFilters)}${seriesClause(view, rows, seriesColumn)}.`;
}

function heatmapBody(
  view: SummaryView,
  rows: string[][],
  valueColumn: string | undefined,
  xColumn: string | undefined,
  yColumn: string | undefined,
  beforeFilters: boolean,
): string {
  if (!valueColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const points = numericPoints(view, rows, valueColumn);
  if (points.length === 0) {
    return noNumericSentence(view, rows, valueColumn, beforeFilters);
  }

  const { min, max } = numericRange(points);

  const describe = (point: NumericPoint): string => {
    const coordinates: string[] = [];
    if (xColumn) {
      coordinates.push(`x = ${cellText(cellValue(view, point.row, xColumn))}`);
    }
    if (yColumn) {
      coordinates.push(`y = ${cellText(cellValue(view, point.row, yColumn))}`);
    }
    const value = formatNumber(point.value);
    return coordinates.length > 0
      ? `${value} (${coordinates.join(", ")})`
      : value;
  };

  return `${valueColumn} ranges from ${describe(min)} to ${describe(max)} across ${rowCountPhrase(rows.length, beforeFilters)}.`;
}

function scatterBody(
  view: SummaryView,
  rows: string[][],
  xColumn: string | undefined,
  yColumn: string | undefined,
  seriesColumn: string | undefined,
  beforeFilters: boolean,
): string {
  if (!xColumn || !yColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const points: Array<{ x: number; y: number }> = [];
  rows.forEach((row) => {
    const x = toNumber(cellValue(view, row, xColumn));
    const y = toNumber(cellValue(view, row, yColumn));
    if (x !== undefined && y !== undefined) {
      points.push({ x, y });
    }
  });

  if (points.length === 0) {
    return `${rowCountPhrase(rows.length, beforeFilters)}, no numeric values in ${xColumn} and ${yColumn}.`;
  }

  const bounds = points.reduce(
    (accumulator, point) => ({
      minX: Math.min(accumulator.minX, point.x),
      maxX: Math.max(accumulator.maxX, point.x),
      minY: Math.min(accumulator.minY, point.y),
      maxY: Math.max(accumulator.maxY, point.y),
    }),
    {
      minX: points[0]!.x,
      maxX: points[0]!.x,
      minY: points[0]!.y,
      maxY: points[0]!.y,
    },
  );

  return `${formatNumber(points.length)} points${beforeFilters ? " (before filters)" : ""}. ${xColumn} ranges from ${formatNumber(bounds.minX)} to ${formatNumber(bounds.maxX)}; ${yColumn} ranges from ${formatNumber(bounds.minY)} to ${formatNumber(bounds.maxY)}${seriesClause(view, rows, seriesColumn)}.`;
}

interface SeriesSummary {
  label: string;
  total: number;
  order: number;
  points: SeriesPoint[];
}

function timeSeriesBody(
  view: SummaryView,
  rows: string[][],
  xColumn: string | undefined,
  yColumn: string | undefined,
  seriesColumn: string | undefined,
  kinds: Record<string, ColumnKind>,
  beforeFilters: boolean,
): string {
  if (!xColumn || !yColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const xKind = kinds[xColumn];
  const points: SeriesPoint[] = [];
  rows.forEach((row, index) => {
    const y = toNumber(cellValue(view, row, yColumn));
    if (y === undefined) {
      return;
    }
    const xRaw = cellValue(view, row, xColumn) ?? "";
    const series = seriesColumn
      ? cellText(cellValue(view, row, seriesColumn))
      : "";
    points.push({
      index,
      row,
      value: y,
      xRaw,
      xSort: xSortValue(xRaw, xKind),
      series,
    });
  });

  if (points.length === 0) {
    return noNumericSentence(view, rows, yColumn, beforeFilters);
  }

  // Stable sort by x; equal x keeps data order, which is also the tie rule for
  // first/last/peak.
  const sorted = [...points].sort((a, b) =>
    compareSortValues(a.xSort, b.xSort, a.xRaw, b.xRaw),
  );

  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const formatX = (point: SeriesPoint): string =>
    formatXValue(point.xRaw, xKind);

  const lead = `${formatNumber(points.length)} points${beforeFilters ? " (before filters)" : ""} of ${yColumn} over ${xColumn}, from ${formatX(first)} to ${formatX(last)}.`;

  const peakOf = (seriesPoints: SeriesPoint[]): SeriesPoint =>
    seriesPoints.reduce((peak, point) =>
      point.value > peak.value ? point : peak,
    );

  if (!seriesColumn) {
    const peak = peakOf(sorted);
    return `${lead} Starts at ${formatNumber(first.value)}, ends at ${formatNumber(last.value)}, peaks at ${formatNumber(peak.value)} on ${formatX(peak)}.`;
  }

  const groups = new Map<string, SeriesSummary>();
  sorted.forEach((point) => {
    let group = groups.get(point.series);
    if (!group) {
      group = {
        label: point.series || "(blank)",
        total: 0,
        order: groups.size,
        points: [],
      };
      groups.set(point.series, group);
    }
    group.total += point.value;
    group.points.push(point);
  });

  const ordered = Array.from(groups.values()).sort(
    (a, b) => b.total - a.total || a.order - b.order,
  );
  const shown = ordered.slice(0, MAX_SERIES);
  const sentences = shown.map((group) => {
    const groupFirst = group.points[0]!;
    const groupLast = group.points[group.points.length - 1]!;
    const peak = peakOf(group.points);
    return `${group.label}: starts at ${formatNumber(groupFirst.value)}, ends at ${formatNumber(groupLast.value)}, peaks at ${formatNumber(peak.value)} on ${formatX(peak)}.`;
  });

  const remaining = ordered.length - shown.length;
  if (remaining > 0) {
    sentences.push(`and ${formatNumber(remaining)} more series.`);
  }

  return [lead, ...sentences].join(" ");
}

function stateTimelineBody(
  view: SummaryView,
  rows: string[][],
  options: Record<string, unknown>,
  kinds: Record<string, ColumnKind>,
  beforeFilters: boolean,
): string {
  const entityColumn = toStringOption(options, "entity");
  const startColumn = toStringOption(options, "start");
  const endColumn = toStringOption(options, "end");
  const stateColumn = toStringOption(options, "state");

  if (!startColumn || !endColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const starts = rows
    .map((row) => cellValue(view, row, startColumn) ?? "")
    .filter((value) => value.trim() !== "");
  const ends = rows
    .map((row) => cellValue(view, row, endColumn) ?? "")
    .filter((value) => value.trim() !== "");

  const startKind = kinds[startColumn];
  const endKind = kinds[endColumn];
  const sortedStarts = [...starts].sort((a, b) =>
    compareSortValues(xSortValue(a, startKind), xSortValue(b, startKind), a, b),
  );
  const sortedEnds = [...ends].sort((a, b) =>
    compareSortValues(xSortValue(a, endKind), xSortValue(b, endKind), a, b),
  );

  const first = sortedStarts[0];
  const last = sortedEnds[sortedEnds.length - 1];
  const range =
    first && last
      ? `, from ${formatXValue(first, startKind)} to ${formatXValue(last, endKind)}`
      : "";

  const entityCount = entityColumn
    ? distinctValues(view, rows, entityColumn).length
    : undefined;
  const stateCount = stateColumn
    ? distinctValues(view, rows, stateColumn).length
    : undefined;
  const entities =
    entityCount === undefined
      ? ""
      : ` for ${formatNumber(entityCount)} ${pluralize(entityCount, "entity", "entities")} (${entityColumn})`;
  const states =
    stateCount === undefined
      ? ""
      : ` with ${formatNumber(stateCount)} ${pluralize(stateCount, "state", "states")} (${stateColumn})`;

  return `${formatNumber(rows.length)} ${pluralize(rows.length, "interval", "intervals")}${beforeFilters ? " (before filters)" : ""}${range}${entities}${states}.`;
}

function metricValue(value: string | undefined): string {
  const numeric = toNumber(value);
  if (numeric !== undefined) {
    return formatNumber(numeric);
  }

  return cellText(value);
}

function metricBody(
  view: SummaryView,
  rows: string[][],
  options: Record<string, unknown>,
  beforeFilters: boolean,
): string {
  const valueColumn = toStringOption(options, "value");
  if (!valueColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const row = rows[0]!;
  const rawValue = cellValue(view, row, valueColumn);
  if (rawValue === undefined || rawValue.trim() === "") {
    return `${rowCountPhrase(rows.length, beforeFilters)}, no value in ${valueColumn}.`;
  }

  const parts = [`${valueColumn} = ${metricValue(rawValue)}`];
  const compareColumn = toStringOption(options, "compare");
  if (compareColumn) {
    const rawCompare = cellValue(view, row, compareColumn);
    if (rawCompare !== undefined && rawCompare.trim() !== "") {
      parts.push(`${compareColumn} = ${metricValue(rawCompare)}`);
    }
  }

  const unit =
    typeof options.unit === "string" && options.unit.length > 0
      ? options.unit
      : undefined;
  const unitSuffix = unit ? ` (${unit})` : "";

  return `${parts.join(", ")}${unitSuffix}.`;
}

function gaugeBody(
  view: SummaryView,
  rows: string[][],
  options: Record<string, unknown>,
  beforeFilters: boolean,
): string {
  const valueColumn = toStringOption(options, "value");
  if (!valueColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const points = numericPoints(view, rows, valueColumn);
  if (points.length === 0) {
    return noNumericSentence(view, rows, valueColumn, beforeFilters);
  }

  const min = typeof options.min === "number" ? options.min : 0;
  const max = typeof options.max === "number" ? options.max : undefined;
  const unit =
    typeof options.unit === "string" && options.unit.length > 0
      ? options.unit
      : undefined;

  const value = `${formatNumber(points[0]!.value)}${unit ? ` ${unit}` : ""}`;
  const scale =
    max === undefined
      ? ""
      : ` on a scale of ${formatNumber(min)} to ${formatNumber(max)}`;

  return `${valueColumn} = ${value}${scale}.`;
}

function meterBody(
  view: SummaryView,
  rows: string[][],
  options: Record<string, unknown>,
  beforeFilters: boolean,
): string {
  const valueColumn = toStringOption(options, "value");
  if (!valueColumn) {
    return `${rowCountPhrase(rows.length, beforeFilters)}.`;
  }

  const maxColumn = toStringOption(options, "max");
  const labelColumn = toStringOption(options, "label");
  const unitColumn = toStringOption(options, "unit");

  const parts: string[] = [];
  rows.slice(0, MAX_METER_ROWS).forEach((row, index) => {
    const value = toNumber(cellValue(view, row, valueColumn));
    if (value === undefined) {
      return;
    }

    const label =
      cellText(cellValue(view, row, labelColumn)) || `Meter ${index + 1}`;
    const max = maxColumn
      ? toNumber(cellValue(view, row, maxColumn))
      : undefined;
    const unit = unitColumn ? cellText(cellValue(view, row, unitColumn)) : "";

    const amount =
      max === undefined
        ? `${formatNumber(value)}%`
        : `${formatNumber(value)} of ${formatNumber(max)}`;
    parts.push(`${label}: ${amount}${unit ? ` ${unit}` : ""}`);
  });

  if (parts.length === 0) {
    return noNumericSentence(view, rows, valueColumn, beforeFilters);
  }

  const shown = Math.min(rows.length, MAX_METER_ROWS);
  const countText =
    rows.length > shown
      ? `${formatNumber(shown)} of ${formatNumber(rows.length)} meters`
      : rowCountPhrase(rows.length, beforeFilters, "meter", "meters");

  return `${countText}: ${parts.join("; ")}.`;
}

interface RenderedTable {
  text: string;
  fits: boolean;
}

function escapeTableCell(value: string): string {
  return cellText(value).replace(/\|/g, "\\|");
}

function rawCellLength(value: string): number {
  return value.replace(/\s+/g, " ").trim().length;
}

function renderMarkdownTable(
  columns: string[],
  rows: string[][],
): RenderedTable {
  const headerCells = columns.map((column) => escapeTableCell(column));
  const bodyCells = rows.map((row) =>
    columns.map((_, index) => escapeTableCell(row[index] ?? "")),
  );
  const rawCells = [
    ...columns,
    ...rows.flatMap((row) => columns.map((_, index) => row[index] ?? "")),
  ];
  const cellsFit = rawCells.every(
    (cell) => rawCellLength(cell) <= MAX_CELL_CHARS,
  );
  const lines = [
    `| ${headerCells.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...bodyCells.map((cells) => `| ${cells.join(" | ")} |`),
  ];
  const text = lines.join("\n");
  const fits =
    columns.length > 0 &&
    rows.length <= MAX_TABLE_ROWS &&
    columns.length <= MAX_TABLE_COLUMNS &&
    cellsFit &&
    text.length <= MAX_TABLE_CHARS;

  return { text, fits };
}

function tableBody(
  view: SummaryView,
  rows: string[][],
  kinds: Record<string, ColumnKind>,
  beforeFilters: boolean,
): { body: string; table?: string } {
  const columns = columnNames(view);
  const rendered = renderMarkdownTable(columns, rows);
  if (rendered.fits) {
    return { body: "", table: rendered.text };
  }

  const shownColumns = columns.slice(0, MAX_LIST);
  const remainingColumns = columns.length - shownColumns.length;
  const columnList =
    remainingColumns > 0
      ? `${shownColumns.join(", ")}, +${formatNumber(remainingColumns)} more`
      : shownColumns.join(", ");
  const header = `${rowCountPhrase(rows.length, beforeFilters)}, ${formatNumber(columns.length)} columns (${columnList}).`;

  const numericSentences: string[] = [];
  columns
    .filter((column) => kinds[column] === "quantitative")
    .map((column) => ({ column, points: numericPoints(view, rows, column) }))
    .filter(({ points }) => points.length > 0)
    .slice(0, MAX_NUMERIC_STATS)
    .forEach(({ column, points }) => {
      const { min, max } = numericRange(points);
      numericSentences.push(
        `${column} ranges from ${formatNumber(min.value)} to ${formatNumber(max.value)}`,
      );
    });

  const temporalSentences: string[] = [];
  columns
    .filter((column) => kinds[column] === "temporal")
    .map((column) => ({
      column,
      values: rows
        .map((row) => cellValue(view, row, column) ?? "")
        .filter((value) => value.trim() !== ""),
    }))
    .filter(({ values }) => values.length > 0)
    .forEach(({ column, values }) => {
      const sorted = [...values].sort((a, b) =>
        compareSortValues(
          xSortValue(a, "temporal"),
          xSortValue(b, "temporal"),
          a,
          b,
        ),
      );
      temporalSentences.push(
        `${column} spans ${formatDateValue(sorted[0]!)} to ${formatDateValue(sorted[sorted.length - 1]!)}`,
      );
    });

  const stats = [...numericSentences, ...temporalSentences];
  const body = stats.length > 0 ? `${header} ${stats.join("; ")}.` : header;

  return { body };
}

function encodingColumns(view: SummaryView): Set<string> {
  const options = view.options ?? {};
  const names = columnNames(view);
  const known = new Set(names);
  const used = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && known.has(value)) {
      used.add(value);
    }
  };

  switch (view.chart_type) {
    case "bar":
      add(options.x);
      add(options.y);
      add(options.color);
      add(options.label);
      break;
    case "line":
    case "area":
      add(options.x);
      add(options.y);
      add(options.color);
      break;
    case "scatter":
      add(options.x);
      add(options.y);
      add(options.color);
      add(options.size);
      break;
    case "histogram":
      add(options.column);
      add(options.color);
      break;
    case "box":
      add(options.x);
      add(options.y);
      add(options.color);
      break;
    case "heatmap":
      add(options.x);
      add(options.y);
      add(options.value);
      break;
    case "pie":
    case "donut":
    case "waterfall":
      add(options.category);
      add(options.value);
      if (view.chart_type === "waterfall") {
        add(options.is_total);
      }
      break;
    case "funnel":
      add(options.stage);
      add(options.value);
      break;
    case "gauge":
      add(options.value);
      break;
    case "state_timeline":
      add(options.entity);
      add(options.start);
      add(options.end);
      add(options.state);
      break;
    case "table":
    case "text_editor":
      names.forEach((name) => used.add(name));
      break;
    case "metric":
      add(options.value);
      add(options.compare);
      break;
    case "meter":
      add(options.value);
      add(options.max);
      add(options.label);
      add(options.color);
      add(options.unit);
      break;
    default:
      Object.values(options).forEach(add);
      break;
  }

  return used;
}

function notChartedSentence(view: SummaryView, used: Set<string>): string {
  const unused = columnNames(view).filter((name) => !used.has(name));
  if (unused.length === 0) {
    return "";
  }

  const shown = unused.slice(0, MAX_LIST);
  const remaining = unused.length - shown.length;
  const list =
    remaining > 0
      ? `${shown.join(", ")}, +${formatNumber(remaining)} more`
      : shown.join(", ");

  return `Not charted: ${list}.`;
}

function finish(
  view: SummaryView,
  header: string,
  body: string,
  rows: string[][],
): string {
  const used = encodingColumns(view);
  const sentences = [`${header} ${body}`];
  const notCharted = notChartedSentence(view, used);
  if (notCharted) {
    sentences.push(notCharted);
  }

  const charted = sentences.join(" ");
  const rendered = renderMarkdownTable(columnNames(view), rows);
  if (rendered.fits) {
    return `${charted}\n\n${rendered.text}`;
  }

  return charted;
}

function buildSummary(view: SummaryView): string {
  const rows = rowsOf(view);
  const options = view.options ?? {};
  const header = buildHeader(view);
  const beforeFilters = Array.isArray(view.filters) && view.filters.length > 0;

  if (rows.length === 0) {
    return `${header} no rows.`;
  }

  const kinds = columnKinds(view);

  switch (view.chart_type) {
    case "bar": {
      const xColumn = toStringOption(options, "x");
      const yColumn = toStringOption(options, "y");
      const colorColumn = toStringOption(options, "color");
      const body =
        xColumn && kinds[xColumn] === "temporal"
          ? timeSeriesBody(
              view,
              rows,
              xColumn,
              yColumn,
              colorColumn,
              kinds,
              beforeFilters,
            )
          : categoryBody(view, rows, {
              valueColumn: yColumn,
              categoryColumn: xColumn,
              seriesColumn: colorColumn,
              beforeFilters,
            });
      return finish(view, header, body, rows);
    }
    case "line":
    case "area": {
      const body = timeSeriesBody(
        view,
        rows,
        toStringOption(options, "x"),
        toStringOption(options, "y"),
        toStringOption(options, "color"),
        kinds,
        beforeFilters,
      );
      return finish(view, header, body, rows);
    }
    case "scatter": {
      const body = scatterBody(
        view,
        rows,
        toStringOption(options, "x"),
        toStringOption(options, "y"),
        toStringOption(options, "color"),
        beforeFilters,
      );
      return finish(view, header, body, rows);
    }
    case "histogram": {
      const body = histogramBody(
        view,
        rows,
        toStringOption(options, "column"),
        toStringOption(options, "color"),
        beforeFilters,
      );
      return finish(view, header, body, rows);
    }
    case "box": {
      const body = categoryBody(view, rows, {
        valueColumn: toStringOption(options, "y"),
        categoryColumn: toStringOption(options, "x"),
        seriesColumn: toStringOption(options, "color"),
        beforeFilters,
      });
      return finish(view, header, body, rows);
    }
    case "heatmap": {
      const body = heatmapBody(
        view,
        rows,
        toStringOption(options, "value"),
        toStringOption(options, "x"),
        toStringOption(options, "y"),
        beforeFilters,
      );
      return finish(view, header, body, rows);
    }
    case "pie":
    case "donut":
    case "waterfall": {
      const body = categoryBody(view, rows, {
        valueColumn: toStringOption(options, "value"),
        categoryColumn: toStringOption(options, "category"),
        beforeFilters,
      });
      return finish(view, header, body, rows);
    }
    case "funnel": {
      const body = categoryBody(view, rows, {
        valueColumn: toStringOption(options, "value"),
        categoryColumn: toStringOption(options, "stage"),
        beforeFilters,
      });
      return finish(view, header, body, rows);
    }
    case "metric": {
      const body = metricBody(view, rows, options, beforeFilters);
      return finish(view, header, body, rows);
    }
    case "gauge": {
      const body = gaugeBody(view, rows, options, beforeFilters);
      return finish(view, header, body, rows);
    }
    case "meter": {
      const body = meterBody(view, rows, options, beforeFilters);
      return finish(view, header, body, rows);
    }
    case "state_timeline": {
      const body = stateTimelineBody(view, rows, options, kinds, beforeFilters);
      return finish(view, header, body, rows);
    }
    case "table": {
      const { body, table } = tableBody(view, rows, kinds, beforeFilters);
      if (table !== undefined) {
        const count = beforeFilters
          ? `${rowCountPhrase(rows.length, true)}:`
          : "";
        return count ? `${header} ${count}\n${table}` : `${header}\n${table}`;
      }
      return `${header} ${body}`;
    }
    default: {
      const body = `${rowCountPhrase(rows.length, beforeFilters)}.`;
      return finish(view, header, body, rows);
    }
  }
}

function truncateText(text: string): string {
  if (text.length <= MAX_TEXT) {
    return text;
  }

  const limit = MAX_TEXT - 2;
  const boundary = text.lastIndexOf(". ", limit);
  if (boundary > 0) {
    return `${text.slice(0, boundary + 1)} …`;
  }

  return `${text.slice(0, limit)}…`;
}

function legacyText(view: SummaryView, rows: string[][]): string {
  const chartType =
    typeof view?.chart_type === "string" ? view.chart_type : "chart";
  return `Rendering ${chartType} with ${rows.length} rows.`;
}

/**
 * Summarize a parsed render output as a data-shape sentence (plus a markdown
 * table when the whole result is small). Never throws.
 */
export function summarizeRender(view: SummaryView): string {
  let rows: string[][] = [];
  try {
    if (Array.isArray(view?.data?.rows)) {
      rows = view.data!.rows;
    }
  } catch {
    rows = [];
  }

  try {
    return truncateText(buildSummary(view));
  } catch {
    return legacyText(view, rows);
  }
}

export default summarizeRender;
