# Architecture Guide

This document describes how the AGS API MCP Server is designed and why, including the security mechanisms it relies on.

## Table of Contents

- [Overview](#overview)
- [Stateless Design](#stateless-design)
- [Analytics & Visualization Architecture](#analytics--visualization-architecture)
- [Tracing](#tracing)
- [Performance Characteristics](#performance-characteristics)
- [Security](#security)
- [Design Rationale](#design-rationale)
- [Core Tenets](#core-tenets)
- [Adding a Tool](#adding-a-tool)

---

## Overview

The server is built around:
- **Stateless architecture** — no server-side sessions or token storage
- **HTTP-only transport** — single POST endpoint for MCP messages
- **Zod validation** — runtime type safety throughout
- **MCP specification compliance** — full spec adherence
- **Structured responses** — both text content and `structuredContent`

---

## Stateless Design

```
┌─────────────────────────────────────┐
│  No Server-Side State               │
│  - Token in Authorization header    │
│  - Client manages refresh           │
│  - Per-request validation           │
│  - Factory pattern for MCP servers  │
└─────────────────────────────────────┘
```

The single POST endpoint serves both MCP protocol eras through the SDK's
`createMcpHandler`: clients on 2026-07-28 get that revision, and 2025-era
clients are answered statelessly, as before.

**Trade-offs:**
- Simpler deployment (no state to manage)
- Horizontal scaling (no session affinity)
  - **One exception, until AFT-215:** the AFS provenance bridge
    (`src/v2/mcp/session-cache.ts`) is an in-process map keyed by a minted
    `Mcp-Session-Id`. Both provenance members it feeds — the MCP client identity
    and the catalog version — are written on one request and read on a later one,
    so across replicas without affinity they are populated only when both
    requests land on the same process. Attribution degrades to *absent*, never
    wrong, and no request fails. Nothing else in the request path reads it.
- No memory leaks from session accumulation
- Client must handle token refresh

### Authentication Model

The server uses **client-provided bearer tokens**. Clients obtain a JWT externally from AccelByte IAM and pass it on each request:

```
Authorization: Bearer <jwt>
```

The server extracts and uses the token per request. No tokens are stored.

### Validation & Error Handling

- Zod schema validation for all tool inputs and outputs
- `ProtocolError` with proper `ProtocolErrorCode` values
- Structured error responses
- Output schemas defined for all tools

---

## Analytics & Visualization Architecture

The server has two tool families alongside the core OpenAPI tools:
- `run-apis` exposes raw HTTP access to all loaded specs, including `afs.json`
- 16 provider-backed `render_*` tools resolve tabular data through a provider registry and emit strict `structuredContent` payloads for the browser bundle
- `render_text_editor` is the one **input** tool: it is not provider-backed — its value originates in the webview (see below)

### Provider Routing

Each request-scoped server instance builds its own provider registry:
- `facade` resolves `query_id` + `namespace` against the Athena Facade using the per-request effective AGS base URL
- `direct` accepts inline `data_columns` + `data_rows` for small datasets and tests

Because a fresh `McpServer` is created per HTTP POST, provider registration stays request-scoped and hosted-mode tenant routing is preserved.

### Renderer Resource

The analytics UI is shipped as `ui://renderer/index.html`:
- Registered via `@modelcontextprotocol/ext-apps`
- Built by Vite into `dist/v2/renderer/index.html`
- Loaded once and memoized on the server
- Advertises `_meta["ags/bundleVersion"]`
- Validated by the browser bundle against the shared `BUNDLE_VERSION`

The renderer source lives under `src/v2/renderer/**`, while `tsconfig.renderer.json` isolates DOM/browser typing from the server `tsconfig.json`.

### Render Tools

The 16 provider-backed render tools share the same input model: a data source (`provider="facade"` with `query_id` + `namespace`, or `provider="direct"` with inline `data_columns` + `data_rows`), optional `title` / `description` / `column_hints` / `filters`, and tool-specific `options`. Every render tool returns strict structured content keyed by `chart_type`.

Each render tool also returns a short, code-computed data-shape summary as `content[0].text` (`renderers/text-summary.ts`): the chart type and title, the charted columns' range (or a time series' first/last/peak), any uncharted columns, and a markdown table when the whole result is small. The summary is derived only from the rows and the tool's encoding — never SQL, never a guess — and falls back to the old `Rendering …` line if summarization fails. `structuredContent` is unchanged.

| Tool | `chart_type` | Required options | Optional options |
|------|--------------|------------------|------------------|
| `render_bar_chart` | `bar` | `x`, `y` | `color`, `bar_mode`, `orientation`, `label`, `facet_col`, `facet_row`, `x_label`, `y_label`, `tooltip` |
| `render_line_chart` | `line` | `x`, `y` | `color`, `show_points`, `curve`, `facet_col`, `facet_row`, `x_label`, `y_label`, `tooltip` |
| `render_area_chart` | `area` | `x`, `y` | `color`, `stack_mode`, `curve`, `facet_col`, `facet_row`, `x_label`, `y_label`, `tooltip` |
| `render_scatter_chart` | `scatter` | `x`, `y` | `color`, `size`, `trend_line`, `facet_col`, `facet_row`, `x_label`, `y_label`, `tooltip` |
| `render_histogram_chart` | `histogram` | `column` | `bin_count`, `normalize`, `color`, `facet_col`, `facet_row`, `x_label`, `y_label` |
| `render_box_chart` | `box` | `x`, `y` | `color`, `facet_col`, `facet_row`, `x_label`, `y_label` |
| `render_heatmap_chart` | `heatmap` | `x`, `y`, `value` | `color_scheme`, `show_values`, `x_label`, `y_label` |
| `render_pie_chart` | `pie` | `category`, `value` | `show_labels`, `other_threshold` |
| `render_donut_chart` | `donut` | `category`, `value` | `show_labels`, `other_threshold`, `center_label`, `hole` |
| `render_waterfall_chart` | `waterfall` | `category`, `value` | `is_total`, `x_label`, `y_label` |
| `render_funnel_chart` | `funnel` | `stage`, `value` | `orientation`, `show_conversion` |
| `render_gauge_chart` | `gauge` | `value`, `max` | `min`, `thresholds`, `unit` |
| `render_state_timeline_chart` | `state_timeline` | `entity`, `start`, `end`, `state` | — |
| `render_table` | `table` | — | `columns_order`, `page_size` |
| `render_metric` | `metric` | `value` | `compare`, `label`, `unit`, `format` |
| `render_meter` | `meter` | `value` | `max`, `label`, `color`, `unit`, `format` |

#### Text editor (input tool)

`render_text_editor` does not use a provider. It loads an editable document into the webview
(CodeMirror 6) with syntax highlighting and a language picker, plus a markdown preview.

| Tool | `chart_type` | Required input | Optional input |
|------|--------------|----------------|----------------|
| `render_text_editor` | `text_editor` | `content` | `language` (`markdown`\|`json`\|`yaml`\|`javascript`\|`text`), `title` |

- **Display mode:** fullscreen → editor; inline/pip → preview (rendered markdown, or read-only
  highlighted code with folding). The webview reads `hostContext.displayMode` and can toggle via
  `requestDisplayMode`.
- **Exits (both verbatim, both stateless):** the edited bytes leave the webview by value, never
  regenerated by the model —
  `updateModelContext` (embedded resource → assistant reads it this turn) and `downloadFile`
  (embedded resource → durable file that survives chat compaction). A clipboard copy is the
  universal fallback. Each action is capability-gated via `getHostCapabilities()`.
- The server stores nothing; persistence to an API (e.g. AFS `…/context`) stays downstream and
  model-driven.

For write-side API calls (POST/PUT/PATCH/DELETE through `run-apis`), the tool uses MCP elicitation to request user approval before execution.

#### Dashboard (home surface)

The renderer resource has **two modes, one bundle**: the default single-result mode (each tool call `replaceChildren`) and a **dashboard** mode (`chart_type:"dashboard"`) that accumulates pinned queries. The app-shell dispatches the dashboard branch before the chart fallthrough; the dashboard view (`src/v2/renderer/views/dashboard.ts`) owns a usage header plus a pinned-query grid and rebuilds each card body with the same `renderChart`/`renderTable`/`renderMetric` views.

| Tool | Visibility | Purpose |
|------|------------|---------|
| `open_dashboard` | model-facing | Returns a **metadata-only** `dashboard` payload (pins + `quota/usage`, **no rows**) bound to the renderer resource. Small and safe to persist in chat history. |
| `load_dashboard` | app-only | The widget's self-load: resolves each pin's **cached** rows via the existing `GET .../queries/{id}` path and the usage header, returning full `RenderOutput`s. Rows reach the widget here, never the transcript. |
| `get_quota_usage` | app-only | Proxies `GET .../quota/usage` for the header. |
| `pin_query` / `unpin_query` | app-only | Create/delete a pin in the downstream `.../pinned-queries` store. |
| `update_pinned_query` | app-only | Edit a pin's layout/label — `title` (rename), `span` (grid width 1–12), `position` — via the facade `PATCH` (partial update; SQL/`query_id`/render-spec immutable; not billable). |
| `refresh_pinned_query` / `refresh_all_pinned` | app-only | Force a SQL re-run (the only billing path); refresh-all is budget-gated and stops on `429`. |

A pin stores **SQL (source of truth) + last `query_id` (cache pointer) + render spec (`render_tool` + opaque `render_options`)** — never rows. Card bodies are rebuilt from the stored `render_tool` via a registry in `renderers/define.ts` (`buildPinRenderOutput`), so any of the 16 charts re-renders with no bespoke code.

**Live vs. static pins.** A pin's source is inferred per pin (no `provider` field): a **live** pin carries a `query_id` and resolves rows from the facade (refreshable, durable downstream); a **static** pin carries inline `data_columns`/`data_rows` — those rows *are* the data (a snapshot, built via `buildPinRenderOutput(..., dataSource:"direct")`, capped at `MAX_ROWS_DEFAULT`). Static pins are **transient** (model-held, never persisted, never billed): `resolvePinCard` builds them without touching the facade, the refresh tools return them unchanged, and the view shows a "Snapshot" badge with no Refresh. The inline rows ride along on both `PinnedQueryMeta` and `PinnedQueryCard` so a self-load/focus reload round-trips them instead of dropping to stale.

> **Dev-only.** Static/direct pins are gated behind `DASHBOARD_ALLOW_DIRECT_PINS` (default `false`) — a development flag, not a customer-facing option. In production this is off, so dashboards are **live-only**.

**Layout.** Each pin has an optional `span` (integer 1–12, clamped; default 4) placing it on a fixed **12-column** grid in fullscreen; cards are a fixed height (`--dashboard-card-height`) with the body scrolling inside. Compact/inline and containers narrower than 720px collapse to a single column (spans ignored). `span` is layout-only. In fullscreen a **live** pin's `span` is user-editable via **Wider**/**Narrower** kebab items (disabled at the 1/12 bounds) and its title via inline click-to-edit; both persist through `update_pinned_query` → facade `PATCH`, applied optimistically and rolled back on failure. Static/snapshot pins are read-only here — they have no durable row, so a snapshot's width/title is changed by re-prompting the model to re-open the dashboard.

Lifecycle invariants:
- **Open never re-runs SQL.** `load_dashboard` resolves cached results only; an expired/absent `query_id` yields a *stale* card ("click Refresh"), so a dashboard of moving-window queries can't bill on every open (denial-of-wallet defense).
- **Refresh is the only re-run path** and is always an explicit user click.
- **Restart survival without trusting replay:** the widget self-calls `load_dashboard` on mount and on `visibilitychange`, reconstructing from the stateless server even if the host evicted the original result (context compaction). Sizing reads `hostContext.containerDimensions.height` (fixed body, scroll inside — never report content height); display modes are read from the merged `getHostContext()`.
- **Abuse resistance:** all card text is set via `textContent` (never `innerHTML`); `render_options` is re-validated against the chart schema in both the server and the bundle, and each card renders inside its own `try/catch` so a hostile pin shows an inline error instead of executing or blanking the grid.

Pin persistence lives downstream in athena-facade-api (`.../pinned-queries`); the MCP server stays a stateless proxy (`src/v2/mcp/tools/providers/pinned-queries.ts`). These endpoints are now in the bundled afs spec, so `open_dashboard`/`load_dashboard`/`get_quota_usage` and the save/refresh tools call them directly. Where an environment's facade hasn't deployed them, the call returns an HTTP error: save/refresh surface it and `load_dashboard` falls back to model-held pins with a notice. A server build whose bundled spec predates these endpoints still degrades with a clear `PINNED_QUERIES_UNAVAILABLE` error (the `runApi` lookup miss).

### Chrome System (UI Affordances)

The renderer's buttons, badges, and footer notes — Pin, Refresh, Remove, the spend header, the "source: inline" and scanned-bytes notes — are not hand-wired per view. They are **chrome**: small declarative affordances resolved from one catalog and placed by data-driven eligibility, so the standalone result view and the dashboard (header + cards) stay consistent and adding an affordance is a one-file change. The system is **client-owned** and lives entirely in the webview bundle (`src/v2/renderer/chrome/**`): the server emits only pure context (provider data, stats, capabilities, `data_source`) as JSON on the render output, and the bundle owns the registry, the resolver (placement), and the binder (behavior). Nothing here touches the stateless server contract.

#### Context model

`buildChromeContext()` (`chrome/context.ts`) assembles a `ChromeContext` for the surface being rendered, split into four namespaces so unrelated concerns can't bleed together (`shared/chrome-context.ts`):

- **`core`** — a **sealed** `CoreCtx` (`container`, `renderType`, `permissions`, optional `pin`): the only general-purpose context every chrome may read. It is held shut by a compile-time witness (`Record<keyof CoreCtx, true>`) plus a runtime allowlist and a guardrail test, so growing it is a deliberate, reviewed change rather than a casual diff.
- **`provider`** — a discriminated `ContextFragment` union: `facade` (`canRefresh: true`, carries `sql`/`stats`) or `direct` (`canRefresh: false`, an inline snapshot). Refreshability is a consequence of the discriminant, not an independent flag; a new provider adds a union member, never a field on `core`.
- **`render`** — the on-screen payload a chrome forwards when it acts (title, opaque `options`, `renderTool`).
- **`surface`** — live state of the surrounding surface (interactive/fullscreen, pin count, usage snapshot, namespace) read for eligibility.

#### The chrome contract

Each chrome is declared once via `defineChrome<Slice>` (`chrome/types.ts`):

- **`select(ctx) → Slice | null`** fuses "does this apply here?" with "do I have my data?" — `null` means not shown; a non-null slice is exactly what `render`/`intent` read. Eligibility therefore can't drift out of sync with the data a chrome needs.
- **`render(slice) → HTMLElement`** is pure presentation.
- **`intent?(slice) → Intent`** emits one of a closed `IntentType` union (`pin` \| `remove` \| `refresh-all` \| `reload`); a chrome never calls a server tool itself. Presentational chrome (footer notes) omits it.
- **`effect?(slice, host) → Dispose`** is lifecycle/event behavior (e.g. the focus-reload subscription), driven through the binder via an `EffectHost` and torn down by the surface's `MountScope`.
- **`region`** (`header-start` \| `header-end` \| `overflow` \| `footer-start` \| `footer-end`), **`scope`** (`item` \| `container`), and **`priority`** govern placement.

#### Pipeline: registry → resolve → frame / binder

`CHROMES` (`chrome/registry.ts`) is **the** single catalog; every surface resolves from it and no surface keeps its own hardcoded list. `resolve(CHROMES, ctx)` (`chrome/resolve.ts`) is the single placement/presence choke point: it runs each chrome's `select`, groups the survivors by region in a fixed `REGION_ORDER`, and is the seam where a future persisted reorder/hide layer would apply (a documented no-op today). The frame (`chrome/frame.ts`) mounts the resolved chrome into the surface's DOM and opens a `MountScope` that owns every effect disposer, so a repaint or teardown removes listeners deterministically. Behavior is mapped in the **binder** (`chrome/binder.ts`): `createDashboardBinder` translates an action to a single `callServerTool` — `pin → pin_query`, `refresh → refresh_pinned_query`, `remove → unpin_query`, `refreshAll → refresh_all_pinned`, `quotaRefresh → get_quota_usage`, `update → update_pinned_query` — and cross-cutting guards (the refresh-all cost confirmation) wrap an entry as middleware (`withCostConfirm`), short-circuiting to a `Cancelled` sentinel when declined. Because the binder is the one place an intent becomes a tool call, the same `pin`/`refresh` intent can map to different tools on different surfaces.

#### Catalog

The eight chromes registered today (`chrome/chromes/*`):

| Chrome | Scope | Region | Shown when | Acts via |
|--------|-------|--------|------------|----------|
| `source-note` | item | footer-start | provider is `direct` (inline snapshot) | — (presentational) |
| `stats-note` | item | footer-end | facade returned scan/timing stats | — (presentational) |
| `pin` | item | header-end | standalone result, pinnable, `canManagePins` | `pin` intent → `pin_query` |
| `sync` | container | header-start | dashboard surface | `reload` on `visibilitychange` (effect) |
| `refresh-all` | container | header-end | dashboard, fullscreen, ≥ 1 pin | `refresh-all` intent → `refresh_all_pinned` (budget-gated) |
| `quota` | container | header-end | dashboard with a usage snapshot | spend bar; effect refreshes it via `get_quota_usage` |
| `refresh` | item | header-end | dashboard card, fullscreen | → `refresh_pinned_query` |
| `grow` / `shrink` | item | overflow (kebab) | dashboard card, fullscreen, **live** pin | "Wider"/"Narrower" — `update` intent → `update_pinned_query` (disabled at span 12/1) |
| `remove` | item | overflow (kebab) | dashboard card, fullscreen | `remove` intent → `unpin_query` |

#### Invariants

- **One catalog, data-driven placement** — adding an affordance is one registry entry + one chrome file; it then appears wherever its `select` matches, with no per-surface list to keep in sync.
- **Sealed shared context** — uncontrolled growth of `CoreCtx` is a build break (witness) and a test failure (allowlist), not a silent diff.
- **Chrome never calls tools** — it emits a typed `Intent`; the binder is the only place an action becomes a `callServerTool`.
- **Deterministic effect lifecycle** — every subscription a chrome opens is owned by the `MountScope` and disposed on repaint/teardown; re-rendering a dashboard over an existing one disposes the prior scope first, so exactly one focus listener is ever live.
- **XSS-safe** — all chrome DOM is built with `textContent`/`createElement`; no `innerHTML`.

### AFS Spec Integration

The Athena Facade spec is loaded like any other OpenAPI spec and exposed through `search-apis`, `describe-apis`, and `run-apis`. The relevant operations:

| Operation | Purpose |
|-----------|---------|
| `POST /afs/v1/admin/namespaces/{namespace}/queries` | Submit an Athena SQL query |
| `GET /afs/v1/admin/namespaces/{namespace}/queries/{id}` | Poll status; fetch rows when terminal |
| `GET /afs/v1/admin/namespaces/{namespace}/tables` | List/search tables in a database |
| `GET /afs/v1/admin/namespaces/{namespace}/tables/{database}/{table}` | Fetch full table metadata |

If you intend to render via `provider="facade"`, submit with `wait_ms=0` and poll the GET endpoint until `status="SUCCEEDED"`. If the submit returns `200` with inline rows on the fast path, render those `columns` and `rows` directly with `provider="direct"` instead of reusing the returned `query_id`.

`openapi-specs/afs.json` joins the existing spec set, so Athena Facade access stays on the same contract as the rest of the OpenAPI-backed API surface.

---

## Tracing

OpenTelemetry tracing is off unless an exporter is configured (see [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#tracing-opentelemetry)). `src/v2/instrumentation.ts` is loaded with `node --import` so the ESM modules it patches (`http`, `express`, `pino`) are hooked before the app imports them. Without the flag, the server runs untraced.

A traced request looks like this:

```
POST /mcp/:namespace                 HTTP server span, continues the HTTP traceparent
└── request handler - /mcp/:namespace
    └── tools/call run-apis           one span per tool call (may be re-parented, see below)
        └── GET                       outbound AGS call, carries this server's traceparent
```

**Where the tool span's parent comes from.** In order: a `traceparent` in the `run-apis` `headers` argument, then one in the request's `_meta`, then the HTTP request's context. AGS Assistant uses the first: its MCP client sends no trace headers on the HTTP request. When the tool span is re-parented this way it keeps a span link to the HTTP request span.

**Outbound trace headers.** With tracing on, a caller's `traceparent`/`tracestate` in `run-apis` `headers` is removed and the HTTP instrumentation injects this server's, so AGS receives exactly one. With tracing off the caller's is forwarded unchanged. Only W3C trace context is propagated, not baggage.

**Attributes.** Tool spans carry `mcp.method.name`, `gen_ai.tool.name` (or `unknown` for an unregistered name), `jsonrpc.request.id` and, for `run-apis`/`describe-apis`, `ags.operation.id` (`spec:METHOD:/path/template`). Error spans record only the error type. Outbound `url.full` drops the query string, which can hold user identifiers. Request and response headers and bodies are never recorded.

**Sampling.** Every request with a remote parent is sampled by trace id at `OTEL_TRACES_SAMPLER_ARG`, ignoring the caller's sampled flag: on a public endpoint that flag is caller-controlled.

**Not traced.** `/health`, Express middleware layers, and outbound calls outside a request (spec loading, JWKS prewarm).

**Logs.** Pino lines written inside a traced request carry `trace_id`, `span_id` and `trace_flags`. Logs still go to stderr only.

## Performance Characteristics

- **Memory:** constant per request (no accumulation)
- **Connections:** short-lived HTTP requests
- **Cleanup:** automatic per-request cleanup
- **Scaling:** stateless, scales horizontally freely

---

## Security

The server stores no tokens, has no sessions, and trusts client-provided JWTs after verifying their signatures.

### JWT Signature Verification

All Bearer tokens are cryptographically verified using JWKS (JSON Web Key Set):

1. **Discovery**: The JWKS URI is fetched from `{agsBaseUrl}/.well-known/oauth-authorization-server`
2. **Verification**: Token signatures are validated against the public keys from the JWKS endpoint
3. **Algorithm**: Only RS256 is accepted (prevents algorithm confusion attacks)
4. **Issuer Validation**: The token's `iss` claim is verified against the expected AGS base URL
5. **Expiration**: Tokens must be within their `exp` window (30s clock tolerance)
6. **Audience**: Optional `aud` claim validation (configurable via middleware options)

Invalid or forged tokens receive a `401 Unauthorized` response.

### JWKS Caching

To minimize latency and reduce load on the authorization server:

- **JWKS URI discovery** is cached for 10 minutes (configurable via `JWKS_CACHE_TTL_MS`)
- **Signing keys** are cached for 10 minutes (configurable via `JWKS_CACHE_MAX_AGE`)
- **Rate limiting**: Maximum 10 JWKS requests per minute (configurable via `JWKS_RATE_LIMIT`)
- **Cache size**: Limited to 50 entries to prevent unbounded memory growth
- **Pre-warming**: JWKS cache is pre-warmed on server startup when auth is enabled

### Hosted Mode

In hosted (multi-tenant) mode, the AGS base URL is derived from the request's `Host` header. Additional protections include:

- Token issuer is validated against the derived host URL
- Mismatched issuers return `403 Forbidden`

### SSRF Protection

The `serverUrl` parameter has been removed from the `run-apis` tool across all implementations (V1 HTTP, V1 stdio, V2 MCP). Server URLs now come from:

1. `AB_BASE_URL` environment variable (or hosted-mode per-request AGS base URL)
2. OpenAPI specification `servers` / Swagger 2 `host` metadata when no environment base URL is configured

As defense-in-depth, all outbound requests are checked against private/internal IP ranges:

**IPv4:**
- `127.0.0.0/8` (loopback)
- `10.0.0.0/8` (RFC 1918 Class A)
- `172.16.0.0/12` (RFC 1918 Class B)
- `192.168.0.0/16` (RFC 1918 Class C)
- `169.254.0.0/16` (link-local / cloud metadata)
- `100.64.0.0/10` (CGNAT)
- `198.18.0.0/15` (benchmarking)
- `0.0.0.0` (unspecified)
- `255.255.255.255` (broadcast)

**IPv6:**
- `::1` (loopback)
- `fe80::/10` (link-local)
- `fc00::/7` (unique local)
- `fd00::/8` (unique local)
- IPv4-mapped IPv6 (`::ffff:x.x.x.x`) — normalized and checked against IPv4 patterns

**Hostnames:**
- `localhost` and `*.localhost`
- `metadata.google.internal` (GCP metadata service)
- `metadata.azure.com` (Azure metadata service)

Blocked requests are logged with `event: "ssrf_blocked"` for security monitoring.

#### DNS Rebinding Mitigation

Hostnames are resolved via `dns.resolve4`/`dns.resolve6` and all resolved IP addresses are validated against the private IP patterns before the HTTP request is made. This prevents attackers from returning a public IP during initial validation and a private IP when the actual connection is established.

### Security Logging

Structured security events are logged for monitoring and incident response:

| Event | Level | Description |
|-------|-------|-------------|
| `auth_failure` | WARN | Authentication failure (invalid token, expired, wrong issuer) |
| `auth_success` | DEBUG | Successful authentication |
| `suspicious_request` | WARN | Suspicious activity (issuer mismatch, missing claims) |
| `rate_limit_exceeded` | WARN | Rate limit threshold exceeded |
| `ssrf_blocked` | WARN | Outbound request to private/internal address blocked |

All security events include the client IP address. Configure `TRUST_PROXY` when behind a reverse proxy to ensure accurate IP logging.

#### Monitoring and Alerting

Security events are emitted as structured JSON logs. Forward them to your log aggregation/SIEM system and configure alerts for the following conditions:

| Alert | Filter | Threshold | Action |
|-------|--------|-----------|--------|
| High auth failure rate | `event = "auth_failure"` | > 10% of total auth requests over 5 min | Investigate for credential stuffing or misconfigured clients |
| SSRF attempts detected | `event = "ssrf_blocked"` | Any occurrence (should be rare) | Review source IP, inspect request patterns |
| Suspicious requests | `event = "suspicious_request"` | > 5 events from single IP in 1 min | Review auth logs, consider IP blocking |
| Rate limit exceeded | `event = "rate_limit_exceeded"` | Frequent from legitimate users | Review rate limit configuration |

**Log aggregation filter:**
```
event IN ("auth_failure", "ssrf_blocked", "suspicious_request", "rate_limit_exceeded")
```

**Dashboard suggestions:**
- Event counts by type over time
- Top source IPs by auth failure count
- Auth failure reasons breakdown (expired, wrong issuer, invalid signature)

### Rate Limiting

- Configurable via `RATE_LIMIT_ENABLED`, `RATE_LIMIT_WINDOW_MINS`, and `RATE_LIMIT_MAX`
- Defaults: 1000 requests per 15-minute window per IP
- Rate limit violations are logged as security events

### Security Headers

Helmet middleware provides:

- `Content-Security-Policy`
- `Strict-Transport-Security` (HSTS)
- `X-Frame-Options`
- `X-Content-Type-Options`
- And other standard security headers

See [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md) for configuration of the security-related env vars.

---

## Design Rationale

- **Stateless** — aligns with modern API design (JWT bearer tokens); no session bugs, leaks, or race conditions.
- **HTTP POST-only** — most deployments are HTTP-based; MCP spec permits `405` for `GET`/`DELETE`; simpler to debug, monitor, and load-balance.
- **No server-managed OAuth** — clients control token lifecycle and can use any auth method; keeps the server stateless.

---

## Core Tenets

The server gives an AI assistant access to every AGS API, as the signed-in user, through one server.

1. **One generic path to every API.** The model calls every API through `search-apis`, `describe-apis` and `run-apis`, not a tool per endpoint. Every tool definition takes up the model's context whether it is used or not, so the model loads an API's details through these three only when it needs them.
2. **An improvement works for every service.** Make the model better at APIs through that shared path and the specs, not through tools for one service. A tool for one service helps only that service, and once one service has its own tools, there is no reason to refuse the next.
3. **Know-how is content, not code.** How to do a task with the APIs (which endpoints, in what order) ships as a playbook or a workflow. It costs context only when used, and adding one needs no code.
4. **One server to install.** New capabilities, such as analytics, are added to this server, not shipped as a separate one, so users get them without installing anything new.
5. **The server acts as the user.** The server has no credentials of its own: AGS calls carry the caller's token, so it can never do more than the user could.
6. **Structured output is the contract.** Tools return `structuredContent`; a consumer that needs another format builds it from that. Formatting for one consumer serves only that consumer.

---

## Adding a Tool

A new model-facing tool is added only if the answer to every question is yes.

| Question | If no, use instead |
|----------|--------------------|
| **Does it do something the model can't do with `search-apis`, `describe-apis` and `run-apis`?** For example: combine calls across services, show a UI, or read something the model never sees. A tool that maps to one endpoint is a no. | If the model can't find the endpoint, improve its summary in the owning service's OpenAPI spec. If it needs to know which endpoints to call and in what order, add a playbook; if the steps are fixed, a workflow. |
| **Does it work for every service, or for none in particular?** A tool for one service (`ams_*`, `adt_*`) is a no. | Add a playbook or workflow for that service, or improve the shared path: `search-apis`, `describe-apis`, `run-apis` or the OpenAPI specs. |
| **Is it useful to every client, not shaped for one consumer?** An export built for one destination (a Slack file, for example) is a no. | Return `structuredContent`, and let that consumer build its own format from it. |

A tool that passes is still built to the design rationale and core tenets above: stateless, using the caller's token, with `structuredContent` output.

**Exceptions:**

- **App-only tools** (`visibility: ["app"]`) skip these questions. Only an MCP App widget calls them, and the model never sees them, so they cost it no context. They still follow the tenets.
- **MCP App products.** An MCP App product is a UI the user works in: it shows what text can't, such as charts, or lets the user act in it, such as pinning or editing. MCP App products, such as AI Analytics (the `render_*` tools and `open_dashboard`), may be specific to one service, because an MCP App can only be opened by a tool, and tenet 4 keeps that tool in this server. They must still pass the other two questions.

**When to revisit.** These rules reflect what MCP clients and models can do today. Re-review them when that changes, including but not limited to:

- clients broadly support loading tools on demand or MCP skills, which changes what tenets 1 and 3 assume;
- models handle many more tools, or larger tool arguments, without losing accuracy;
- a proposed tool fails the questions, but the team still believes it belongs here.

Change a rule by opening a PR against this section, not by adding an exception in code.

---

## References

- [MCP Specification (2025-11-25)](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [Implementation: src/v2/](../src/v2/)
