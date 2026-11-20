// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  summarizeRender,
  type SummaryColumn,
  type SummaryView,
} from "../../../../../src/v2/mcp/tools/renderers/text-summary.js";

function makeView(
  chartType: string,
  columns: SummaryColumn[],
  rows: string[][],
  options: Record<string, unknown>,
  extras: Partial<SummaryView> = {},
): SummaryView {
  return {
    chart_type: chartType,
    data: { columns, rows },
    options,
    ...extras,
  };
}

function columns(...pairs: Array<[string, string]>): SummaryColumn[] {
  return pairs.map(([name, type]) => ({ name, type }));
}

const DAY_COLUMN: SummaryColumn = { name: "day", type: "date" };

describe("summarizeRender", () => {
  test("matches the reviewer's bar chart example", () => {
    const view = makeView(
      "bar",
      columns(["platform", "varchar"], ["dau", "bigint"]),
      [
        ["Switch", "450"],
        ["PC", "1200"],
        ["Xbox", "900"],
      ],
      { x: "platform", y: "dau" },
      { title: "DAU by platform" },
    );

    const text = summarizeRender(view);
    assert.equal(
      text.split("\n")[0],
      'Bar chart "DAU by platform": dau ranges from 450 (platform = Switch) to 1,200 (platform = PC) across 3 rows.',
    );
    // The whole result fits the table rule, so it is appended.
    assert.match(text, /\n\n\| platform \| dau \|/);
  });

  test("matches the reviewer's line chart example", () => {
    const rows: string[][] = [];
    const start = Date.UTC(2026, 7, 1);
    for (let index = 0; index < 90; index += 1) {
      const day = new Date(start + index * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const dau =
        day === "2026-09-14" ? 1310 : 812 + Math.round((index * 228) / 89);
      rows.push([day, String(dau), String(100 + index), String(50 + index)]);
    }

    const view = makeView(
      "line",
      columns(
        ["day", "date"],
        ["dau", "bigint"],
        ["wau", "bigint"],
        ["mau", "bigint"],
      ),
      rows,
      { x: "day", y: "dau" },
      { title: "DAU" },
    );

    assert.equal(
      summarizeRender(view),
      'Line chart "DAU": 90 points of dau over day, from 2026-08-01 to 2026-10-29. Starts at 812, ends at 1,040, peaks at 1,310 on 2026-09-14. Not charted: wau, mau.',
    );
  });

  test("omits a missing title but keeps the colon", () => {
    const text = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"]),
        [["a", "1"]],
        { x: "k", y: "v" },
      ),
    );
    assert.match(
      text,
      /^Bar chart: v ranges from 1 \(k = a\) to 1 \(k = a\) across 1 row\./,
    );
  });

  test("trims and collapses the title and caps it at 100 chars", () => {
    const longTitle = "x".repeat(120);
    const text = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"]),
        [["a", "1"]],
        { x: "k", y: "v" },
        { title: `  My\nTitle  ` },
      ),
    );
    assert.match(text, /^Bar chart "My Title":/);

    const capped = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"]),
        [["a", "1"]],
        { x: "k", y: "v" },
        { title: longTitle },
      ),
    );
    const title = capped.split('"')[1]!;
    assert.equal(title.length, 100);
    assert.ok(title.endsWith("…"));
  });

  test("formats numbers with separators, at most 2 decimals, and no trailing zeros", () => {
    const view = makeView(
      "pie",
      columns(["cat", "varchar"], ["value", "double"]),
      [
        ["a", "1234.567"],
        ["b", "0.25"],
        ["c", "12.5"],
        ["d", "1000"],
      ],
      { category: "cat", value: "value" },
    );
    const text = summarizeRender(view);
    assert.match(
      text,
      /value ranges from 0\.25 \(cat = b\) to 1,234\.57 \(cat = a\)/,
    );
  });

  test("a line chart formats midnight timestamps as dates and keeps real times as-is", () => {
    const view = makeView(
      "line",
      columns(["ts", "timestamp"], ["v", "bigint"]),
      [
        ["2026-01-01T00:00:00.000Z", "10"],
        ["2026-01-02T13:45:00.000Z", "20"],
      ],
      { x: "ts", y: "v" },
    );
    const text = summarizeRender(view);
    assert.match(text, /from 2026-01-01 to 2026-01-02T13:45:00\.000Z/);
    assert.match(text, /peaks at 20 on 2026-01-02T13:45:00\.000Z/);
  });

  test("a bar chart with a temporal x axis is summarized as a time series", () => {
    const view = makeView(
      "bar",
      [DAY_COLUMN, { name: "v", type: "bigint" }],
      [
        ["2026-01-02", "5"],
        ["2026-01-01", "2"],
      ],
      { x: "day", y: "v" },
    );
    assert.equal(
      summarizeRender(view).split("\n")[0],
      "Bar chart: 2 points of v over day, from 2026-01-01 to 2026-01-02. Starts at 2, ends at 5, peaks at 5 on 2026-01-02.",
    );
  });

  test("an area chart is summarized as a time series", () => {
    const view = makeView(
      "area",
      [DAY_COLUMN, { name: "v", type: "bigint" }],
      [
        ["2026-01-01", "1"],
        ["2026-01-02", "3"],
        ["2026-01-03", "2"],
      ],
      { x: "day", y: "v" },
      { title: "Traffic" },
    );
    const text = summarizeRender(view);
    assert.match(
      text,
      /^Area chart "Traffic": 3 points of v over day, from 2026-01-01 to 2026-01-03\. Starts at 1, ends at 2, peaks at 3 on 2026-01-02\./,
    );
  });

  test("caps series sentences at five, ordered by total, then reports the rest", () => {
    const rows: string[][] = [];
    const regions = ["A", "B", "C", "D", "E", "F"];
    regions.forEach((region, regionIndex) => {
      for (let point = 0; point < 4; point += 1) {
        // Totals: A=16, B=12, C=8, D=4, E=3, F=2.
        const base = (regions.length - regionIndex) * 4;
        rows.push([`2026-01-0${point + 1}`, String(base + point), region]);
      }
    });

    const view = makeView(
      "line",
      [
        DAY_COLUMN,
        { name: "v", type: "bigint" },
        { name: "region", type: "varchar" },
      ],
      rows,
      { x: "day", y: "v", color: "region" },
    );

    const text = summarizeRender(view);
    assert.match(
      text,
      /^Line chart: 24 points of v over day, from 2026-01-01 to 2026-01-04\./,
    );
    assert.match(text, /A: starts at 24/);
    assert.match(text, /E: starts at 8/);
    assert.doesNotMatch(text, /F: starts at/);
    assert.match(text, /and 1 more series\./);
    // 24 rows do not fit the table rule.
    assert.doesNotMatch(text, /\| --- \|/);
  });

  test("summarizes scatter charts as the range of both axes", () => {
    const view = makeView(
      "scatter",
      columns(["x", "double"], ["y", "double"], ["grp", "varchar"]),
      [
        ["1", "10", "a"],
        ["9", "2", "b"],
        ["5", "6", "a"],
      ],
      { x: "x", y: "y", color: "grp" },
    );
    const text = summarizeRender(view);
    assert.match(
      text,
      /^Scatter chart: 3 points\. x ranges from 1 to 9; y ranges from 2 to 10 in 2 series \(grp\)\./,
    );
  });

  test("summarizes histogram, box, and heatmap charts", () => {
    const histogram = summarizeRender(
      makeView(
        "histogram",
        [{ name: "latency", type: "double" }],
        [["1.2"], ["5.5"], ["99.9"]],
        { column: "latency" },
      ),
    );
    assert.match(
      histogram,
      /^Histogram chart: latency ranges from 1\.2 to 99\.9 across 3 rows\./,
    );

    const box = summarizeRender(
      makeView(
        "box",
        columns(["team", "varchar"], ["score", "bigint"]),
        [
          ["a", "10"],
          ["b", "30"],
          ["a", "20"],
        ],
        { x: "team", y: "score" },
      ),
    );
    assert.match(
      box,
      /^Box chart: score ranges from 10 \(team = a\) to 30 \(team = b\) across 3 rows\./,
    );

    const heatmap = summarizeRender(
      makeView(
        "heatmap",
        columns(
          ["hour", "varchar"],
          ["weekday", "varchar"],
          ["hits", "bigint"],
        ),
        [
          ["09", "Mon", "12"],
          ["10", "Tue", "40"],
        ],
        { x: "hour", y: "weekday", value: "hits" },
      ),
    );
    assert.match(
      heatmap,
      /^Heatmap chart: hits ranges from 12 \(x = 09, y = Mon\) to 40 \(x = 10, y = Tue\) across 2 rows\./,
    );
  });

  test("summarizes category charts (pie, donut, waterfall, funnel)", () => {
    const rows = [
      ["visit", "100"],
      ["signup", "40"],
      ["purchase", "10"],
    ];

    const pie = summarizeRender(
      makeView(
        "pie",
        columns(["stage", "varchar"], ["users", "bigint"]),
        rows,
        { category: "stage", value: "users" },
        { title: "Funnel" },
      ),
    );
    assert.match(
      pie,
      /^Pie chart "Funnel": users ranges from 10 \(stage = purchase\) to 100 \(stage = visit\) across 3 rows\./,
    );

    const donut = summarizeRender(
      makeView(
        "donut",
        columns(["stage", "varchar"], ["users", "bigint"]),
        rows,
        { category: "stage", value: "users" },
      ),
    );
    assert.match(donut, /^Donut chart: users ranges from 10/);

    const waterfall = summarizeRender(
      makeView(
        "waterfall",
        columns(["step", "varchar"], ["delta", "bigint"]),
        [
          ["start", "10"],
          ["add", "5"],
        ],
        { category: "step", value: "delta" },
      ),
    );
    assert.match(
      waterfall,
      /^Waterfall chart: delta ranges from 5 \(step = add\) to 10 \(step = start\)/,
    );

    const funnel = summarizeRender(
      makeView(
        "funnel",
        columns(["stage", "varchar"], ["value", "bigint"]),
        rows,
        { stage: "stage", value: "value" },
      ),
    );
    assert.match(
      funnel,
      /^Funnel chart: value ranges from 10 \(stage = purchase\)/,
    );
  });

  test("summarizes metric, gauge, and meter values copied from the row", () => {
    const metric = summarizeRender(
      makeView(
        "metric",
        columns(["revenue", "double"], ["prev", "double"]),
        [["1234.5", "1000"]],
        { value: "revenue", compare: "prev", unit: "USD" },
        { title: "Revenue" },
      ),
    );
    assert.equal(
      metric.split("\n")[0],
      'Metric "Revenue": revenue = 1,234.5, prev = 1,000 (USD).',
    );

    const gauge = summarizeRender(
      makeView("gauge", [{ name: "cpu", type: "double" }], [["72.5"]], {
        value: "cpu",
        min: 0,
        max: 100,
        unit: "%",
      }),
    );
    assert.equal(
      gauge.split("\n")[0],
      "Gauge chart: cpu = 72.5 % on a scale of 0 to 100.",
    );

    const meter = summarizeRender(
      makeView(
        "meter",
        columns(
          ["name", "varchar"],
          ["used", "double"],
          ["cap", "double"],
          ["unit", "varchar"],
        ),
        [
          ["api", "5", "10", "GB"],
          ["db", "0.25", "2", "GB"],
        ],
        { value: "used", max: "cap", label: "name", unit: "unit" },
      ),
    );
    assert.equal(
      meter.split("\n")[0],
      "Meter: 2 meters: api: 5 of 10 GB; db: 0.25 of 2 GB.",
    );
  });

  test("caps a meter list at ten rows", () => {
    const rows = Array.from({ length: 12 }, (_, index) => [
      `m${index + 1}`,
      String(index + 1),
    ]);
    const text = summarizeRender(
      makeView(
        "meter",
        columns(["label", "varchar"], ["value", "bigint"]),
        rows,
        { value: "value", label: "label" },
      ),
    );
    const summary = text.split("\n\n")[0]!;
    assert.match(summary, /^Meter: 10 of 12 meters: m1: 1%;/);
    assert.match(summary, /m10: 10%\./);
    assert.doesNotMatch(summary, /m11/);
  });

  test("summarizes state timelines by interval count, range, entities, and states", () => {
    const view = makeView(
      "state_timeline",
      columns(
        ["entity", "varchar"],
        ["start", "timestamp"],
        ["end", "timestamp"],
        ["state", "varchar"],
      ),
      [
        ["a", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", "up"],
        ["b", "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z", "down"],
        ["a", "2026-01-03T00:00:00Z", "2026-01-04T00:00:00Z", "up"],
      ],
      { entity: "entity", start: "start", end: "end", state: "state" },
    );
    assert.equal(
      summarizeRender(view).split("\n")[0],
      "State timeline chart: 3 intervals, from 2026-01-01 to 2026-01-04 for 2 entities (entity) with 2 states (state).",
    );
  });

  test("renders a full markdown table when the table result fits", () => {
    const view = makeView(
      "table",
      columns(["name", "varchar"], ["score", "bigint"]),
      [
        ["a|b", "1"],
        ["line\nbreak", "2"],
      ],
      {},
      { title: "Scores" },
    );
    const text = summarizeRender(view);
    assert.equal(
      text,
      'Table "Scores":\n| name | score |\n| --- | --- |\n| a\\|b | 1 |\n| line break | 2 |',
    );
  });

  test("fixture boundary: 20 rows fit, 21 rows do not; 8 columns fit, 9 do not", () => {
    const fitRows = Array.from({ length: 20 }, (_, index) => [
      String(index),
      `r${index}`,
    ]);
    const fits = summarizeRender(
      makeView(
        "table",
        columns(["n", "bigint"], ["name", "varchar"]),
        fitRows,
        {},
      ),
    );
    assert.match(fits, /\n\| n \| name \|/);

    const overflowRows = [...fitRows, ["20", "r20"]];
    const overflow = summarizeRender(
      makeView(
        "table",
        columns(["n", "bigint"], ["name", "varchar"]),
        overflowRows,
        {},
      ),
    );
    assert.match(overflow, /^Table: 21 rows, 2 columns \(n, name\)\./);
    assert.doesNotMatch(overflow, /\| --- \|/);

    const eightColumns = Array.from({ length: 8 }, (_, index) => [
      `c${index}`,
      "bigint",
    ]) as Array<[string, string]>;
    const eightFits = summarizeRender(
      makeView(
        "table",
        columns(...eightColumns),
        [eightColumns.map((_, index) => String(index))],
        {},
      ),
    );
    assert.match(eightFits, /\n\| c0 \|/);

    const nineColumns = [...eightColumns, ["c8", "bigint"]] as Array<
      [string, string]
    >;
    const nineOverflow = summarizeRender(
      makeView(
        "table",
        columns(...nineColumns),
        [nineColumns.map((_, index) => String(index))],
        {},
      ),
    );
    assert.match(
      nineOverflow,
      /9 columns \(c0, c1, c2, c3, c4, c5, c6, c7, \+1 more\)/,
    );
    assert.doesNotMatch(nineOverflow, /\| --- \|/);
  });

  test("fixture boundary: an 80-char cell fits a table, an 81-char cell does not", () => {
    const cell80 = "x".repeat(80);
    const fits = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"]),
        [[cell80, "1"]],
        { x: "k", y: "v" },
      ),
    );
    assert.match(fits, /\| --- \|/);

    const cell81 = "x".repeat(81);
    const overflow = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"]),
        [[cell81, "1"]],
        { x: "k", y: "v" },
      ),
    );
    assert.doesNotMatch(overflow, /\| --- \|/);
  });

  test("a table over the 4,000-char rendering limit falls back to the column summary", () => {
    const wideColumns: Array<[string, string]> = Array.from(
      { length: 8 },
      (_, index) => [`c${index}`, "varchar"],
    );
    const rows = Array.from({ length: 20 }, () =>
      wideColumns.map(() => "y".repeat(70)),
    );
    const text = summarizeRender(
      makeView("table", columns(...wideColumns), rows, {}),
    );
    assert.match(text, /^Table: 20 rows, 8 columns/);
    assert.doesNotMatch(text, /\| --- \|/);
  });

  test("a table too large to render lists numeric ranges and date spans", () => {
    const rows = Array.from({ length: 21 }, (_, index) => [
      String(index),
      `2026-01-${String(index + 1).padStart(2, "0")}`,
      `n${index}`,
    ]);
    const text = summarizeRender(
      makeView(
        "table",
        columns(["score", "bigint"], ["day", "date"], ["name", "varchar"]),
        rows,
        {},
        { title: "Big" },
      ),
    );
    assert.equal(
      text,
      'Table "Big": 21 rows, 3 columns (score, day, name). score ranges from 0 to 20; day spans 2026-01-01 to 2026-01-21.',
    );
  });

  test("limits numeric column statistics to four columns", () => {
    const names = ["a", "b", "c", "d", "e"];
    const rows = Array.from({ length: 21 }, () => names.map(() => "1"));
    const text = summarizeRender(
      makeView(
        "table",
        columns(
          ...(names.map((name) => [name, "bigint"]) as Array<[string, string]>),
        ),
        rows,
        {},
      ),
    );
    assert.match(
      text,
      /a ranges from 1 to 1; b ranges from 1 to 1; c ranges from 1 to 1; d ranges from 1 to 1\./,
    );
    assert.doesNotMatch(text, /e ranges from/);
  });

  test("appends a markdown table to a small non-table result", () => {
    const text = summarizeRender(
      makeView(
        "pie",
        columns(["cat", "varchar"], ["value", "bigint"]),
        [
          ["a", "1"],
          ["b", "2"],
        ],
        { category: "cat", value: "value" },
      ),
    );
    assert.match(
      text,
      /\n\n\| cat \| value \|\n\| --- \| --- \|\n\| a \| 1 \|\n\| b \| 2 \|$/,
    );
  });

  test("ties for min, max, and peak resolve to the first row in data order", () => {
    const category = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"]),
        [
          ["first", "450"],
          ["second", "450"],
          ["third", "1200"],
          ["fourth", "1200"],
        ],
        { x: "k", y: "v" },
      ),
    );
    assert.match(
      category,
      /v ranges from 450 \(k = first\) to 1,200 \(k = third\)/,
    );

    const line = summarizeRender(
      makeView(
        "line",
        [DAY_COLUMN, { name: "v", type: "bigint" }],
        [
          ["2026-01-01", "9"],
          ["2026-01-02", "9"],
          ["2026-01-03", "1"],
        ],
        { x: "day", y: "v" },
      ),
    );
    assert.match(line, /peaks at 9 on 2026-01-01\./);
  });

  test("skips null, empty, and non-numeric values in the value column", () => {
    const view = makeView(
      "bar",
      columns(["k", "varchar"], ["v", "bigint"]),
      [
        ["a", "null"],
        ["b", ""],
        ["c", "n/a"],
        ["d", "5"],
      ],
      { x: "k", y: "v" },
    );
    const text = summarizeRender(view);
    assert.match(
      text,
      /^Bar chart: v ranges from 5 \(k = d\) to 5 \(k = d\) across 4 rows\./,
    );
  });

  test("reports when no numeric values remain", () => {
    const text = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "varchar"]),
        [
          ["a", "null"],
          ["b", ""],
          ["c", "n/a"],
        ],
        { x: "k", y: "v" },
      ),
    );
    assert.equal(
      text.split("\n")[0],
      "Bar chart: 3 rows, no numeric values in v.",
    );
  });

  test("reports zero rows without a table", () => {
    const text = summarizeRender(
      makeView(
        "line",
        columns(["day", "date"], ["v", "bigint"]),
        [],
        { x: "day", y: "v" },
        { title: "Empty" },
      ),
    );
    assert.equal(text, 'Line chart "Empty": no rows.');
  });

  test("notes client-side filters after the row count", () => {
    const view = makeView(
      "bar",
      columns(["k", "varchar"], ["v", "bigint"]),
      [
        ["a", "1"],
        ["b", "2"],
      ],
      { x: "k", y: "v" },
      { filters: [{ column: "k", op: "eq", value: "a" }] },
    );
    assert.equal(
      summarizeRender(view).split("\n")[0],
      "Bar chart: v ranges from 1 (k = a) to 2 (k = b) across 2 rows (before filters).",
    );
  });

  test("lists uncharted columns, capped at eight", () => {
    const extra: Array<[string, string]> = Array.from(
      { length: 10 },
      (_, index) => [`extra${index}`, "varchar"],
    );
    const text = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"], ...extra),
        [["a", "1"]],
        { x: "k", y: "v" },
      ),
    );
    assert.match(
      text,
      /Not charted: extra0, extra1, extra2, extra3, extra4, extra5, extra6, extra7, \+2 more\./,
    );
  });

  test("caps the whole text at 2,000 characters", () => {
    const longColumn = "v".repeat(2_500);
    const text = summarizeRender(
      makeView(
        "line",
        [DAY_COLUMN, { name: longColumn, type: "bigint" }],
        [
          ["2026-01-01", "1"],
          ["2026-01-02", "2"],
        ],
        { x: "day", y: longColumn },
      ),
    );
    assert.ok(text.length <= 2_000, `expected <= 2000, got ${text.length}`);
    assert.ok(text.endsWith("…"));
  });

  test("never includes sql or query_id", () => {
    const view = {
      ...makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"]),
        [["a", "1"]],
        { x: "k", y: "v" },
      ),
      sql: "SELECT secret FROM table",
      query_id: "query-secret-id",
    } as SummaryView;

    const text = summarizeRender(view);
    assert.doesNotMatch(text, /SELECT secret/);
    assert.doesNotMatch(text, /query-secret-id/);
  });

  test("never throws on malformed input", () => {
    const malformed: unknown[] = [
      null,
      undefined,
      {},
      { data: { rows: "not-a-row-array" } },
      { chart_type: "bar", data: { columns: [], rows: [["x"]] } },
      {
        chart_type: "bar",
        data: { columns: null, rows: [["x"]] },
        options: null,
      },
      {
        chart_type: "line",
        data: { columns: [{ name: "a" }], rows: [[null]] },
        options: { x: "a", y: "a" },
      },
    ];

    for (const view of malformed) {
      const text = summarizeRender(view as SummaryView);
      assert.equal(typeof text, "string");
      assert.ok(text.length > 0);
    }
  });
  test("omits a table instead of truncating when the final text would exceed 2,000 chars", () => {
    // ~3.3k-char table: under the old 4,000-char table limit but over the
    // 2,000-char final-text limit, so the old code appended then cut a row.
    const wideColumns: Array<[string, string]> = [
      ["id", "varchar"],
      ["v", "bigint"],
      ["note", "varchar"],
    ];
    const rows = Array.from({ length: 20 }, (_, index) => [
      `id-${index}-${"x".repeat(70)}`,
      String(index),
      "y".repeat(75),
    ]);

    const chart = summarizeRender(
      makeView("bar", columns(...wideColumns), rows, { x: "id", y: "v" }),
    );
    assert.ok(chart.length <= 2_000);
    assert.doesNotMatch(chart, /\| --- \|/);
    assert.doesNotMatch(chart, /…/);

    const table = summarizeRender(
      makeView(
        "table",
        columns(["a", "varchar"], ["b", "varchar"]),
        Array.from({ length: 20 }, () => ["a".repeat(80), "b".repeat(80)]),
        {},
      ),
    );
    assert.ok(table.length <= 2_000);
    assert.doesNotMatch(table, /\| --- \|/);
    assert.match(table, /^Table: 20 rows, 2 columns/);
  });

  test("keeps data order for nominal x instead of sorting alphabetically", () => {
    const view = makeView(
      "line",
      columns(["month", "varchar"], ["v", "bigint"]),
      [
        ["March", "3"],
        ["January", "1"],
        ["February", "2"],
      ],
      { x: "month", y: "v" },
    );

    assert.match(
      summarizeRender(view),
      /^Line chart: 3 points of v over month, from March to February\. Starts at 3, ends at 2, peaks at 3 on March\./,
    );
  });

  test("skips unparseable time values for first, last, peak, and ranges", () => {
    const line = summarizeRender(
      makeView(
        "line",
        columns(["ts", "timestamp"], ["v", "bigint"]),
        [
          ["2026-01-02T00:00:00Z", "5"],
          ["not-a-date", "100"],
          ["2026-01-01T00:00:00Z", "2"],
        ],
        { x: "ts", y: "v" },
      ),
    );
    assert.match(
      line,
      /from 2026-01-01 to 2026-01-02\. Starts at 2, ends at 5, peaks at 5 on 2026-01-02\./,
    );
    assert.doesNotMatch(line, /peaks at 100/);

    const rows = Array.from({ length: 21 }, (_, index) => [
      String(index),
      index === 3
        ? "not-a-date"
        : `2026-01-${String(index + 1).padStart(2, "0")}`,
    ]);
    const table = summarizeRender(
      makeView(
        "table",
        columns(["v", "bigint"], ["ts", "timestamp"]),
        rows,
        {},
      ),
    );
    assert.match(table, /ts spans 2026-01-01 to 2026-01-21\./);
  });

  test("parses zone-less timestamps as UTC regardless of the host timezone", () => {
    const original = process.env.TZ;
    process.env.TZ = "Asia/Jakarta";
    try {
      const view = makeView(
        "line",
        columns(["ts", "timestamp"], ["v", "bigint"]),
        [
          ["2026-08-01 00:00:00", "1"],
          ["2026-08-02 00:00:00", "2"],
        ],
        { x: "ts", y: "v" },
      );
      const text = summarizeRender(view);
      assert.match(text, /from 2026-08-01 to 2026-08-02\./);

      const withTime = summarizeRender(
        makeView(
          "line",
          columns(["ts", "timestamp"], ["v", "bigint"]),
          [
            ["2026-08-01 00:00:00", "1"],
            ["2026-08-02 13:45:00", "2"],
          ],
          { x: "ts", y: "v" },
        ),
      );
      assert.match(withTime, /to 2026-08-02 13:45:00\./);
    } finally {
      if (original === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = original;
      }
    }
  });

  test("waterfall excludes total rows from the range and reports the total", () => {
    const view = makeView(
      "waterfall",
      columns(
        ["step", "varchar"],
        ["delta", "bigint"],
        ["is_total", "boolean"],
      ),
      [
        ["start", "10", "false"],
        ["add", "5", "false"],
        ["total", "100", "true"],
      ],
      { category: "step", value: "delta", is_total: "is_total" },
    );

    assert.equal(
      summarizeRender(view).split("\n")[0],
      "Waterfall chart: delta ranges from 5 (step = add) to 10 (step = start) across 3 rows. Total: 100.",
    );
  });

  test("meter keeps the filters note and counts only listed numeric meters", () => {
    const filters = [{ column: "n", op: "eq" as const, value: "m1" }];
    const twelve = Array.from({ length: 12 }, (_, index) => [
      `m${index + 1}`,
      String(index + 1),
    ]);
    const truncated = summarizeRender(
      makeView(
        "meter",
        columns(["n", "varchar"], ["v", "bigint"]),
        twelve,
        { value: "v", label: "n" },
        { filters },
      ),
    );
    assert.match(
      truncated.split("\n")[0]!,
      /^Meter: 10 of 12 meters \(before filters\):/,
    );

    const withSkipped = [...twelve.slice(0, 10), ["bad1", "n/a"], ["bad2", ""]];
    const skipped = summarizeRender(
      makeView(
        "meter",
        columns(["n", "varchar"], ["v", "bigint"]),
        withSkipped,
        { value: "v", label: "n" },
      ),
    );
    assert.match(skipped.split("\n")[0]!, /^Meter: 10 meters:/);
    assert.doesNotMatch(skipped.split("\n")[0]!, /of 12 meters/);
  });

  test("treats tooltip columns as charted", () => {
    const bar = summarizeRender(
      makeView(
        "bar",
        columns(["k", "varchar"], ["v", "bigint"], ["hint", "varchar"]),
        [["a", "1", "h"]],
        { x: "k", y: "v", tooltip: ["hint"] },
      ),
    );
    assert.doesNotMatch(bar, /Not charted: hint/);

    const scatter = summarizeRender(
      makeView(
        "scatter",
        columns(["x", "double"], ["y", "double"], ["hint", "varchar"]),
        [["1", "2", "h"]],
        { x: "x", y: "y", tooltip: ["hint"] },
      ),
    );
    assert.doesNotMatch(scatter, /Not charted: hint/);
  });

  test("large results never build a markdown table", () => {
    const rows = Array.from({ length: 50_000 }, (_, index) => [
      String(index),
      `row-${index}`,
    ]);
    const text = summarizeRender(
      makeView(
        "table",
        columns(["n", "bigint"], ["name", "varchar"]),
        rows,
        {},
      ),
    );
    assert.match(text, /^Table: 50,000 rows, 2 columns \(n, name\)\./);
    assert.doesNotMatch(text, /\|/);
    assert.ok(text.length <= 2_000);
  });

  test("honours column_hints when resolving column types", () => {
    const view = makeView(
      "bar",
      columns(["day", "varchar"], ["v", "bigint"]),
      [
        ["2026-01-02", "5"],
        ["2026-01-01", "2"],
      ],
      { x: "day", y: "v" },
      { column_hints: { day: { type: "temporal" } } },
    );

    assert.match(
      summarizeRender(view),
      /^Bar chart: 2 points of v over day, from 2026-01-01 to 2026-01-02\./,
    );
  });
});
