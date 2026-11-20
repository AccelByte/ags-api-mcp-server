// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  coerceQuantitative,
  isNullLike,
  resolveColumnType,
} from "../../../renderer/views/coerce.js";
import type { RenderOutput } from "../../../shared/render-schemas.js";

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

type ProviderChartOutput = Extract<RenderOutput, { data: unknown }>;

/** Any provider-backed render output; `chart_type` is widened so callers can
 * pass a parsed render tool payload without narrowing it in `define.ts`. */
export type SummaryView = Omit<
  ProviderChartOutput,
  "chart_type" | "options"
> & {
  chart_type: string;
  options?: Record<string, unknown>;
};

const MAX_TEXT = 2_000;
const MAX_TABLE_ROWS = 20;
const MAX_TABLE_COLUMNS = 8;
const MAX_CELL_CHARS = 80;
const MAX_TITLE_CHARS = 100;
const MAX_SERIES = 5;
const MAX_LIST = 8;
const MAX_METER_ROWS = 10;
const MAX_NUMERIC_STATS = 4;

const NUMBER_FORMAT = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
});

/** Agent date-only timestamps are already UTC in JS; this matches the
 * zone-less timestamp formats Athena returns. */
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ZONE_LESS_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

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
  xValue: number | undefined;
  series: string;
}

interface SummaryContext {
  view: SummaryView;
  rows: string[][];
  columns: string[];
  indexes: Map<string, number>;
  kinds: Record<string, ColumnKind>;
  beforeFilters: boolean;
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
  if (value === undefined || value === null || isNullLike(value)) {
    return undefined;
  }

  const parsed = coerceQuantitative(value);
  return typeof parsed === "number" ? parsed : undefined;
}

/**
 * Parse an Athena timestamp. Zone-less values (`2026-08-01 00:00:00.000`) are
 * explicitly UTC — `new Date("YYYY-MM-DD HH:MM:SS")` would otherwise read them
 * in the host's local time and make the output timezone-dependent.
 */
function parseTimestamp(value: string): number | undefined {
  if (value === undefined || value === null || isNullLike(value)) {
    return undefined;
  }

  const text = value.trim();
  if (text === "") {
    return undefined;
  }

  if (ZONE_LESS_TIMESTAMP_PATTERN.test(text)) {
    return Date.parse(`${text.replace(" ", "T")}Z`);
  }

  if (DATE_ONLY_PATTERN.test(text)) {
    return Date.parse(text);
  }

  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** `YYYY-MM-DD` when the parsed (UTC) time part is midnight, otherwise as-is. */
function formatDateValue(value: string): string {
  const text = cellText(value);
  const timestamp = parseTimestamp(text);
  if (timestamp === undefined) {
    return text;
  }

  const date = new Date(timestamp);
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

/** Total order over sort keys: numbers before strings, then within type. */
function compareSortValues(a: number | string, b: number | string): number {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }

  if (typeof a === "number") {
    return -1;
  }

  if (typeof b === "number") {
    return 1;
  }

  return a.localeCompare(b);
}

function sortKey(value: string, kind: ColumnKind | undefined): number | string {
  if (kind === "temporal") {
    const timestamp = parseTimestamp(value);
    if (timestamp !== undefined) {
      return timestamp;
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

/** Whether values of this kind have a meaningful sort order. */
function isSortableKind(kind: ColumnKind | undefined): boolean {
  return kind === "temporal" || kind === "quantitative";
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

function columnKinds(
  columns: SummaryColumn[],
  hints: SummaryView["column_hints"],
): Record<string, ColumnKind> {
  const kinds: Record<string, ColumnKind> = {};
  try {
    columns.forEach((column) => {
      kinds[column.name] = resolveColumnType(column, hints?.[column.name]);
    });
  } catch {
    return kinds;
  }

  return kinds;
}

function createContext(view: SummaryView): SummaryContext {
  const columns = view.data?.columns ?? [];
  const indexes = new Map<string, number>();
  columns.forEach((column, index) => {
    if (!indexes.has(column.name)) {
      indexes.set(column.name, index);
    }
  });

  return {
    view,
    rows: view.data?.rows ?? [],
    columns: columns.map((column) => column.name),
    indexes,
    kinds: columnKinds(columns, view.column_hints),
    beforeFilters: Array.isArray(view.filters) && view.filters.length > 0,
  };
}

function cellOf(
  ctx: SummaryContext,
  row: string[],
  column: string | undefined,
): string | undefined {
  if (!column) {
    return undefined;
  }

  const index = ctx.indexes.get(column);
  return index === undefined ? undefined : row[index];
}

function numericPoints(
  ctx: SummaryContext,
  column: string | undefined,
  rows: string[][] = ctx.rows,
): NumericPoint[] {
  if (!column) {
    return [];
  }

  const points: NumericPoint[] = [];
  rows.forEach((row, index) => {
    const value = toNumber(cellOf(ctx, row, column));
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
  ctx: SummaryContext,
  column: string | undefined,
  rows: string[][] = ctx.rows,
): string[] {
  if (!column) {
    return [];
  }

  const seen = new Set<string>();
  rows.forEach((row) => {
    seen.add(cellText(cellOf(ctx, row, column)));
  });
  return Array.from(seen);
}

function seriesClause(
  ctx: SummaryContext,
  colorColumn: string | undefined,
): string {
  if (!colorColumn) {
    return "";
  }

  const count = distinctValues(ctx, colorColumn).length;
  return ` in ${formatNumber(count)} ${pluralize(count, "series", "series")} (${colorColumn})`;
}

function noNumericSentence(
  rows: string[][],
  column: string,
  beforeFilters: boolean,
): string {
  return `${rowCountPhrase(rows.length, beforeFilters)}, no numeric values in ${column}.`;
}

interface CategoryOptions {
  valueColumn: string | undefined;
  categoryColumn: string | undefined;
  seriesColumn?: string | undefined;
  /** Rows used for the min/max range (defaults to all rows). */
  rangeRows?: string[][];
}

function categoryBody(ctx: SummaryContext, options: CategoryOptions): string {
  const { valueColumn, categoryColumn, seriesColumn, rangeRows } = options;
  if (!valueColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const points = numericPoints(ctx, valueColumn, rangeRows ?? ctx.rows);
  if (points.length === 0) {
    return noNumericSentence(ctx.rows, valueColumn, ctx.beforeFilters);
  }

  const { min, max } = numericRange(points);

  const describe = (point: NumericPoint): string => {
    const value = formatNumber(point.value);
    if (!categoryColumn) {
      return value;
    }
    const category = cellText(cellOf(ctx, point.row, categoryColumn));
    return `${value} (${categoryColumn} = ${category})`;
  };

  return `${valueColumn} ranges from ${describe(min)} to ${describe(max)} across ${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}${seriesClause(ctx, seriesColumn)}.`;
}

function histogramBody(
  ctx: SummaryContext,
  column: string | undefined,
  seriesColumn: string | undefined,
): string {
  if (!column) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const points = numericPoints(ctx, column);
  if (points.length === 0) {
    return noNumericSentence(ctx.rows, column, ctx.beforeFilters);
  }

  const { min, max } = numericRange(points);

  return `${column} ranges from ${formatNumber(min.value)} to ${formatNumber(max.value)} across ${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}${seriesClause(ctx, seriesColumn)}.`;
}

function heatmapBody(
  ctx: SummaryContext,
  valueColumn: string | undefined,
  xColumn: string | undefined,
  yColumn: string | undefined,
): string {
  if (!valueColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const points = numericPoints(ctx, valueColumn);
  if (points.length === 0) {
    return noNumericSentence(ctx.rows, valueColumn, ctx.beforeFilters);
  }

  const { min, max } = numericRange(points);

  const describe = (point: NumericPoint): string => {
    const coordinates: string[] = [];
    if (xColumn) {
      coordinates.push(`x = ${cellText(cellOf(ctx, point.row, xColumn))}`);
    }
    if (yColumn) {
      coordinates.push(`y = ${cellText(cellOf(ctx, point.row, yColumn))}`);
    }
    const value = formatNumber(point.value);
    return coordinates.length > 0
      ? `${value} (${coordinates.join(", ")})`
      : value;
  };

  return `${valueColumn} ranges from ${describe(min)} to ${describe(max)} across ${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
}

function scatterBody(
  ctx: SummaryContext,
  xColumn: string | undefined,
  yColumn: string | undefined,
  seriesColumn: string | undefined,
): string {
  if (!xColumn || !yColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const points: Array<{ x: number; y: number }> = [];
  ctx.rows.forEach((row) => {
    const x = toNumber(cellOf(ctx, row, xColumn));
    const y = toNumber(cellOf(ctx, row, yColumn));
    if (x !== undefined && y !== undefined) {
      points.push({ x, y });
    }
  });

  if (points.length === 0) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}, no numeric values in ${xColumn} and ${yColumn}.`;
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

  const suffix = ctx.beforeFilters ? " (before filters)" : "";
  return `${formatNumber(points.length)} points${suffix}. ${xColumn} ranges from ${formatNumber(bounds.minX)} to ${formatNumber(bounds.maxX)}; ${yColumn} ranges from ${formatNumber(bounds.minY)} to ${formatNumber(bounds.maxY)}${seriesClause(ctx, seriesColumn)}.`;
}

interface SeriesSummary {
  label: string;
  total: number;
  order: number;
  points: SeriesPoint[];
}

function sortKeyValue(
  value: string,
  kind: ColumnKind | undefined,
): number | undefined {
  if (kind === "temporal") {
    return parseTimestamp(value);
  }
  if (kind === "quantitative") {
    return toNumber(value);
  }
  return undefined;
}

function timeSeriesBody(
  ctx: SummaryContext,
  xColumn: string | undefined,
  yColumn: string | undefined,
  seriesColumn: string | undefined,
): string {
  if (!xColumn || !yColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const xKind = ctx.kinds[xColumn];
  const sortable = isSortableKind(xKind);
  const points: SeriesPoint[] = [];
  ctx.rows.forEach((row, index) => {
    const y = toNumber(cellOf(ctx, row, yColumn));
    if (y === undefined) {
      return;
    }
    const xRaw = cellOf(ctx, row, xColumn) ?? "";
    const xValue = sortKeyValue(xRaw, xKind);
    const series = seriesColumn ? cellText(cellOf(ctx, row, seriesColumn)) : "";
    points.push({ index, row, value: y, xRaw, xValue, series });
  });

  if (points.length === 0) {
    return noNumericSentence(ctx.rows, yColumn, ctx.beforeFilters);
  }

  // Unparseable time values cannot establish a range, so they are skipped for
  // first/last/peak (and for sorting). Nominal/ordinal x keeps data order:
  // alphabetically sorting month names or varchar week numbers ("1", "10", "2")
  // would report the wrong first/last.
  const orderedBase = sortable
    ? points.filter((point) => point.xValue !== undefined)
    : [...points];
  const ordered = sortable
    ? orderedBase.sort((a, b) => a.xValue! - b.xValue!)
    : orderedBase;

  const suffix = ctx.beforeFilters ? " (before filters)" : "";
  const leadBase = `${formatNumber(points.length)} points${suffix} of ${yColumn} over ${xColumn}`;

  if (ordered.length === 0) {
    return `${leadBase}.`;
  }

  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  const formatX = (point: SeriesPoint): string =>
    formatXValue(point.xRaw, xKind);

  const lead = `${leadBase}, from ${formatX(first)} to ${formatX(last)}.`;

  const peakOf = (seriesPoints: SeriesPoint[]): SeriesPoint =>
    seriesPoints.reduce((peak, point) =>
      point.value > peak.value ? point : peak,
    );

  if (!seriesColumn) {
    const peak = peakOf(ordered);
    return `${lead} Starts at ${formatNumber(first.value)}, ends at ${formatNumber(last.value)}, peaks at ${formatNumber(peak.value)} on ${formatX(peak)}.`;
  }

  const groups = new Map<string, SeriesSummary>();
  ordered.forEach((point) => {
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

  const orderedGroups = Array.from(groups.values()).sort(
    (a, b) => b.total - a.total || a.order - b.order,
  );
  const shown = orderedGroups.slice(0, MAX_SERIES);
  const sentences = shown.map((group) => {
    const groupFirst = group.points[0]!;
    const groupLast = group.points[group.points.length - 1]!;
    const peak = peakOf(group.points);
    return `${group.label}: starts at ${formatNumber(groupFirst.value)}, ends at ${formatNumber(groupLast.value)}, peaks at ${formatNumber(peak.value)} on ${formatX(peak)}.`;
  });

  const remaining = orderedGroups.length - shown.length;
  if (remaining > 0) {
    sentences.push(`and ${formatNumber(remaining)} more series.`);
  }

  return [lead, ...sentences].join(" ");
}

function stateTimelineBody(
  ctx: SummaryContext,
  options: Record<string, unknown>,
): string {
  const entityColumn = toStringOption(options, "entity");
  const startColumn = toStringOption(options, "start");
  const endColumn = toStringOption(options, "end");
  const stateColumn = toStringOption(options, "state");

  if (!startColumn || !endColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const startKind = ctx.kinds[startColumn];
  const endKind = ctx.kinds[endColumn];
  const keepParseable = (
    value: string,
    kind: ColumnKind | undefined,
  ): boolean => kind !== "temporal" || parseTimestamp(value) !== undefined;

  const starts = ctx.rows
    .map((row) => cellOf(ctx, row, startColumn) ?? "")
    .filter((value) => value.trim() !== "")
    .filter((value) => keepParseable(value, startKind));
  const ends = ctx.rows
    .map((row) => cellOf(ctx, row, endColumn) ?? "")
    .filter((value) => value.trim() !== "")
    .filter((value) => keepParseable(value, endKind));

  const sortedStarts = [...starts].sort((a, b) =>
    compareSortValues(sortKey(a, startKind), sortKey(b, startKind)),
  );
  const sortedEnds = [...ends].sort((a, b) =>
    compareSortValues(sortKey(a, endKind), sortKey(b, endKind)),
  );

  const first = sortedStarts[0];
  const last = sortedEnds[sortedEnds.length - 1];
  const range =
    first && last
      ? `, from ${formatXValue(first, startKind)} to ${formatXValue(last, endKind)}`
      : "";

  const entityCount = entityColumn
    ? distinctValues(ctx, entityColumn).length
    : undefined;
  const stateCount = stateColumn
    ? distinctValues(ctx, stateColumn).length
    : undefined;
  const entities =
    entityCount === undefined
      ? ""
      : ` for ${formatNumber(entityCount)} ${pluralize(entityCount, "entity", "entities")} (${entityColumn})`;
  const states =
    stateCount === undefined
      ? ""
      : ` with ${formatNumber(stateCount)} ${pluralize(stateCount, "state", "states")} (${stateColumn})`;

  return `${formatNumber(ctx.rows.length)} ${pluralize(ctx.rows.length, "interval", "intervals")}${ctx.beforeFilters ? " (before filters)" : ""}${range}${entities}${states}.`;
}

function metricValue(value: string | undefined): string {
  const numeric = toNumber(value);
  if (numeric !== undefined) {
    return formatNumber(numeric);
  }

  return cellText(value);
}

function metricBody(
  ctx: SummaryContext,
  options: Record<string, unknown>,
): string {
  const valueColumn = toStringOption(options, "value");
  if (!valueColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const row = ctx.rows[0]!;
  const rawValue = cellOf(ctx, row, valueColumn);
  if (rawValue === undefined || rawValue.trim() === "") {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}, no value in ${valueColumn}.`;
  }

  const parts = [`${valueColumn} = ${metricValue(rawValue)}`];
  const compareColumn = toStringOption(options, "compare");
  if (compareColumn) {
    const rawCompare = cellOf(ctx, row, compareColumn);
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
  ctx: SummaryContext,
  options: Record<string, unknown>,
): string {
  const valueColumn = toStringOption(options, "value");
  if (!valueColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const points = numericPoints(ctx, valueColumn);
  if (points.length === 0) {
    return noNumericSentence(ctx.rows, valueColumn, ctx.beforeFilters);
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
  ctx: SummaryContext,
  options: Record<string, unknown>,
): string {
  const valueColumn = toStringOption(options, "value");
  if (!valueColumn) {
    return `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`;
  }

  const maxColumn = toStringOption(options, "max");
  const labelColumn = toStringOption(options, "label");
  const unitColumn = toStringOption(options, "unit");

  const numericRows = ctx.rows
    .map((row, index) => ({
      row,
      index,
      value: toNumber(cellOf(ctx, row, valueColumn)),
    }))
    .filter(
      (entry): entry is { row: string[]; index: number; value: number } =>
        entry.value !== undefined,
    );

  if (numericRows.length === 0) {
    return noNumericSentence(ctx.rows, valueColumn, ctx.beforeFilters);
  }

  const listed = numericRows.slice(0, MAX_METER_ROWS);
  const parts = listed.map(({ row, index, value }) => {
    const label =
      cellText(cellOf(ctx, row, labelColumn)) || `Meter ${index + 1}`;
    const max = maxColumn ? toNumber(cellOf(ctx, row, maxColumn)) : undefined;
    const unit = unitColumn ? cellText(cellOf(ctx, row, unitColumn)) : "";

    const amount =
      max === undefined
        ? `${formatNumber(value)}%`
        : `${formatNumber(value)} of ${formatNumber(max)}`;
    return `${label}: ${amount}${unit ? ` ${unit}` : ""}`;
  });

  const filtersSuffix = ctx.beforeFilters ? " (before filters)" : "";
  const countText =
    numericRows.length > listed.length
      ? `${formatNumber(listed.length)} of ${formatNumber(numericRows.length)} meters${filtersSuffix}`
      : `${rowCountPhrase(listed.length, ctx.beforeFilters, "meter", "meters")}`;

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
  // Check the cheap limits first: a 50k-row result must never build the string.
  if (
    columns.length === 0 ||
    rows.length > MAX_TABLE_ROWS ||
    columns.length > MAX_TABLE_COLUMNS
  ) {
    return { text: "", fits: false };
  }

  const cellsFit =
    columns.every((column) => rawCellLength(column) <= MAX_CELL_CHARS) &&
    rows.every((row) =>
      columns.every(
        (_, index) => rawCellLength(row[index] ?? "") <= MAX_CELL_CHARS,
      ),
    );
  if (!cellsFit) {
    return { text: "", fits: false };
  }

  const headerCells = columns.map((column) => escapeTableCell(column));
  const bodyCells = rows.map((row) =>
    columns.map((_, index) => escapeTableCell(row[index] ?? "")),
  );
  const lines = [
    `| ${headerCells.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...bodyCells.map((cells) => `| ${cells.join(" | ")} |`),
  ];

  return { text: lines.join("\n"), fits: true };
}

function tableSummaryBody(ctx: SummaryContext): string {
  const { columns } = ctx;
  const shownColumns = columns.slice(0, MAX_LIST);
  const remainingColumns = columns.length - shownColumns.length;
  const columnList =
    remainingColumns > 0
      ? `${shownColumns.join(", ")}, +${formatNumber(remainingColumns)} more`
      : shownColumns.join(", ");
  const header = `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}, ${formatNumber(columns.length)} columns (${columnList}).`;

  const numericSentences: string[] = [];
  columns
    .filter((column) => ctx.kinds[column] === "quantitative")
    .map((column) => ({ column, points: numericPoints(ctx, column) }))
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
    .filter((column) => ctx.kinds[column] === "temporal")
    .map((column) => ({
      column,
      values: ctx.rows
        .map((row) => cellOf(ctx, row, column) ?? "")
        .filter((value) => value.trim() !== "")
        .filter((value) => parseTimestamp(value) !== undefined),
    }))
    .filter(({ values }) => values.length > 0)
    .forEach(({ column, values }) => {
      const sorted = [...values].sort((a, b) =>
        compareSortValues(sortKey(a, "temporal"), sortKey(b, "temporal")),
      );
      temporalSentences.push(
        `${column} spans ${formatDateValue(sorted[0]!)} to ${formatDateValue(sorted[sorted.length - 1]!)}`,
      );
    });

  const stats = [...numericSentences, ...temporalSentences];
  return stats.length > 0 ? `${header} ${stats.join("; ")}.` : header;
}

function encodingColumns(view: SummaryView): Set<string> {
  const options = view.options ?? {};
  const names = (view.data?.columns ?? []).map((column) => column.name);
  const known = new Set(names);
  const used = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && known.has(value)) {
      used.add(value);
    }
  };
  const addAll = (values: unknown): void => {
    if (Array.isArray(values)) {
      values.forEach(add);
    }
  };

  switch (view.chart_type) {
    case "bar":
      add(options.x);
      add(options.y);
      add(options.color);
      add(options.label);
      addAll(options.tooltip);
      break;
    case "line":
    case "area":
      add(options.x);
      add(options.y);
      add(options.color);
      addAll(options.tooltip);
      break;
    case "scatter":
      add(options.x);
      add(options.y);
      add(options.color);
      add(options.size);
      addAll(options.tooltip);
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
  const unused = (view.data?.columns ?? [])
    .map((column) => column.name)
    .filter((name) => !used.has(name));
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

function finish(ctx: SummaryContext, header: string, body: string): string {
  const used = encodingColumns(ctx.view);
  const sentences = [`${header} ${body}`];
  const notCharted = notChartedSentence(ctx.view, used);
  if (notCharted) {
    sentences.push(notCharted);
  }

  const charted = sentences.join(" ");
  const rendered = renderMarkdownTable(ctx.columns, ctx.rows);
  const fits =
    rendered.fits && charted.length + 2 + rendered.text.length <= MAX_TEXT;
  if (fits) {
    return `${charted}\n\n${rendered.text}`;
  }

  return charted;
}

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return (
    normalized === "true" ||
    normalized === "1" ||
    normalized === "yes" ||
    normalized === "y" ||
    normalized === "t"
  );
}

function waterfallBody(
  ctx: SummaryContext,
  options: Record<string, unknown>,
): string {
  const valueColumn = toStringOption(options, "value");
  const categoryColumn = toStringOption(options, "category");
  const isTotalColumn = toStringOption(options, "is_total");
  const rangeRows = isTotalColumn
    ? ctx.rows.filter((row) => !isTruthyFlag(cellOf(ctx, row, isTotalColumn)))
    : ctx.rows;

  let body = categoryBody(ctx, {
    valueColumn,
    categoryColumn,
    rangeRows,
  });

  if (valueColumn && isTotalColumn) {
    const totalRow = ctx.rows.find((row) =>
      isTruthyFlag(cellOf(ctx, row, isTotalColumn)),
    );
    const totalValue = totalRow
      ? toNumber(cellOf(ctx, totalRow, valueColumn))
      : undefined;
    if (totalValue !== undefined) {
      body += ` Total: ${formatNumber(totalValue)}.`;
    }
  }

  return body;
}

function buildSummary(view: SummaryView): string {
  const ctx = createContext(view);
  const options = view.options ?? {};
  const header = buildHeader(view);

  if (ctx.rows.length === 0) {
    return `${header} no rows.`;
  }

  switch (view.chart_type) {
    case "bar": {
      const xColumn = toStringOption(options, "x");
      const yColumn = toStringOption(options, "y");
      const colorColumn = toStringOption(options, "color");
      const body =
        xColumn && ctx.kinds[xColumn] === "temporal"
          ? timeSeriesBody(ctx, xColumn, yColumn, colorColumn)
          : categoryBody(ctx, {
              valueColumn: yColumn,
              categoryColumn: xColumn,
              seriesColumn: colorColumn,
            });
      return finish(ctx, header, body);
    }
    case "line":
    case "area": {
      const body = timeSeriesBody(
        ctx,
        toStringOption(options, "x"),
        toStringOption(options, "y"),
        toStringOption(options, "color"),
      );
      return finish(ctx, header, body);
    }
    case "scatter": {
      const body = scatterBody(
        ctx,
        toStringOption(options, "x"),
        toStringOption(options, "y"),
        toStringOption(options, "color"),
      );
      return finish(ctx, header, body);
    }
    case "histogram": {
      const body = histogramBody(
        ctx,
        toStringOption(options, "column"),
        toStringOption(options, "color"),
      );
      return finish(ctx, header, body);
    }
    case "box": {
      const body = categoryBody(ctx, {
        valueColumn: toStringOption(options, "y"),
        categoryColumn: toStringOption(options, "x"),
        seriesColumn: toStringOption(options, "color"),
      });
      return finish(ctx, header, body);
    }
    case "heatmap": {
      const body = heatmapBody(
        ctx,
        toStringOption(options, "value"),
        toStringOption(options, "x"),
        toStringOption(options, "y"),
      );
      return finish(ctx, header, body);
    }
    case "pie":
    case "donut": {
      const body = categoryBody(ctx, {
        valueColumn: toStringOption(options, "value"),
        categoryColumn: toStringOption(options, "category"),
      });
      return finish(ctx, header, body);
    }
    case "waterfall": {
      return finish(ctx, header, waterfallBody(ctx, options));
    }
    case "funnel": {
      const body = categoryBody(ctx, {
        valueColumn: toStringOption(options, "value"),
        categoryColumn: toStringOption(options, "stage"),
      });
      return finish(ctx, header, body);
    }
    case "metric": {
      return finish(ctx, header, metricBody(ctx, options));
    }
    case "gauge": {
      return finish(ctx, header, gaugeBody(ctx, options));
    }
    case "meter": {
      return finish(ctx, header, meterBody(ctx, options));
    }
    case "state_timeline": {
      return finish(ctx, header, stateTimelineBody(ctx, options));
    }
    case "table": {
      const rendered = renderMarkdownTable(ctx.columns, ctx.rows);
      const prefix = ctx.beforeFilters
        ? `${header} ${rowCountPhrase(ctx.rows.length, true)}:`
        : header;
      if (
        rendered.fits &&
        prefix.length + 1 + rendered.text.length <= MAX_TEXT
      ) {
        return `${prefix}\n${rendered.text}`;
      }
      return `${header} ${tableSummaryBody(ctx)}`;
    }
    default: {
      return finish(
        ctx,
        header,
        `${rowCountPhrase(ctx.rows.length, ctx.beforeFilters)}.`,
      );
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

function chartTypeOf(value: unknown): string {
  if (typeof value !== "object" || value === null) {
    return "chart";
  }
  const chartType = (value as Record<string, unknown>).chart_type;
  return typeof chartType === "string" ? chartType : "chart";
}

function legacyText(view: unknown, rowCount: number): string {
  return `Rendering ${chartTypeOf(view)} with ${rowCount} rows.`;
}

function isSummaryView(value: unknown): value is SummaryView {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { chart_type?: unknown }).chart_type === "string"
  );
}

/**
 * Summarize a parsed render output as a data-shape sentence (plus a markdown
 * table when the whole result is small). Never throws.
 */
export function summarizeRender(view: unknown): string {
  if (!isSummaryView(view)) {
    return legacyText(view, 0);
  }

  try {
    return truncateText(buildSummary(view));
  } catch {
    const rows = view.data?.rows;
    return legacyText(view, Array.isArray(rows) ? rows.length : 0);
  }
}
