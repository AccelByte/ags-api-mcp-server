# Changelog

## v2026.7.4 (2026-12-29)

### Added

- **MCP usage on the request log (AFT-1156).** The `Request completed` line of an authenticated MCP request now carries an `mcp` object: `serverVersion`, `protocolVersion`, `clientName`, `clientVersion`, `rpcMethod`, `supportsUi` (whether the client declared MCP Apps support), and for tool calls `toolName` and `toolOutcome` (`ok`, `tool_error` or `protocol_error`). The outcome is whether the tool call itself worked: a `run-apis` call that gets an error back from AGS is `ok`, with the API's answer in `run.status`. `tool_error` covers any error result, including errors the tool throws; `protocol_error` is a call the SDK rejects, such as an unknown tool, logged with `toolName: "unknown"`. `prompts/get` and `resources/read` add `promptName` and `resourceUri`. The core tools add what they were asked: `search` (the `search-apis` inputs, as sent), and `describe` and `run` (the resolved operation only: `operationFound`, plus `operationId`, the spec's `spec:METHOD:/path` id, when the arguments name a real operation; the arguments themselves aren't logged, since a path can carry player data). `run` also records `approval` for writes (`asked`, `allowed`, `refused`, or `unsupported` when the client can't ask the user; an approved write on a 2026-07-28 client logs an `asked` call, then an `allowed` one), the upstream `status`, `errorCode` when AGS sent no response (for example `ECONNABORTED` on a timeout), and `durationMs`. Tokens and the `run-apis` `pathParams`, `query`, `headers` and `body` arguments are never logged. Each logged string is cut at 1,000 characters, and a cut field's original length is recorded under `truncated` (for example `"truncated": {"search.query": 52341}`). A legacy JSON-RPC batch logs only `rpcMethod: "batch"`, since its tool calls would overwrite each other's fields. Requests refused before authentication log as before. A 2025-era client declares its capabilities only on `initialize`, so `supportsUi` is set only on those lines; its revision comes from the `MCP-Protocol-Version` header, which 2025-03-26 clients don't send.
- **The usage log records how a write was approved (AFT-1177).** `run.approvalSource` is `argument` when the model passed `allow` and no prompt was shown, and `prompt` when the decision came back through the client's approval prompt. `argument` means only that no prompt was shown: a client that cannot show one (every 2025-era client) always approves this way, after the server tells the model to ask the user in chat, so filter on `protocolVersion` before reading it as a skipped prompt.

### Changed

- **Requests whose client disconnects are now logged (AFT-1156).** The `Request completed` line is written when the response closes, not when it finishes, so a request whose client disconnects before the response is sent is logged with `statusCode: 499`, `aborted: true`, and whatever its `mcp` object had recorded by then. Before, it wasn't logged at all. Fully sent responses log as before.

### Fixed

- **A very long `search-apis` query can no longer freeze the server (AFT-1183).** In V2, `query` is now limited to 500 characters; a longer one is rejected with an input validation error that names the limit. Search work grows with the number of words and runs on Node's single thread, so nothing else is answered while it runs, and a single query of `a a a …` up to the 10 MB request limit could block every other request, health checks included, for minutes. Real queries are a few words; a 500-character query takes about 30 ms with the bundled specs.

## v2026.7.3 (2026-12-24)

### Fixed

- **Hosted mode binds the route namespace to the host only on Shared Cloud tenant hosts (AFT-1171).** Since v2026.7.1 (AFT-116), `/mcp/<namespace>` was rejected with `403 "Namespace does not match this host or token"` unless the namespace equalled the host's leading label. Most hosts carry no namespace, so this blocked every namespace on `development.accelbyte.io`, `stage.accelbyte.io`, private clouds, custom domains and the Shared Cloud roots, for example AGS Assistant analytics on dev. Tokenless requests were rejected too, so OAuth clients got a `403` instead of the `401` that starts sign-in. The host check now applies only to subdomains of `MCP_TENANT_PARENT_DOMAINS`, which defaults to `prod.`, `stage.` and `internal.gamingservices.accelbyte.io`, the environments where AGS itself binds the namespace to the host. On those tenant hosts, a token whose issuer names another namespace is still rejected. On other hosts the route namespace is not compared with the token, as before v2026.7.1; AGS authorization still applies to every call.

## v2026.7.2 (2026-12-23)

### Changed

- **The write approval prompt has nothing to fill in.** Accepting it approves the `run-apis` write; before, the client also showed a required `allow` field, and accepting without switching it on refused the write. The prompt now names the request, for example `Allow DELETE https://<host>/ugc/v1/admin/namespaces/<namespace>/tags/<tagId>?`. The query string is not shown. The tool's `allow` argument is unchanged.

### Fixed

- **A `run-apis` write can no longer skip approval by claiming to be a GET.** A call with the `apiId` of a write and `method: "GET"` was treated as a read, so the write was sent without asking the user. Approval now depends on the method that will be sent. Read-only mode was not affected.

## v2026.7.1 (2026-12-23)

### Added

- **MCP protocol 2026-07-28 (AFT-1124).** The `/mcp` endpoint now also serves clients that speak MCP revision 2026-07-28, through the SDK's `createMcpHandler`; before, such a request got a 400, and a client that negotiates (such as Claude Code) fell back to the 2025 protocol. Such clients now get 2026-07-28. Their name and version come from `params._meta` on each request, so their AFS queries are still attributed, but without a session: their responses carry no `Mcp-Session-Id`, and their AFS queries no longer carry the catalog version (the `context` member of `X-Ab-AFS-Metadata`). Clients that speak only the 2025 protocol keep their session and the catalog version. Two other changes:
  - The server advertises its tool, prompt and resource lists as fixed (`listChanged: false`), since they never change, to all clients. 2026-07-28 clients that ask for `subscriptions/listen` anyway are refused.
  - When the server cannot build or run its MCP server for a request, it answers `500` with `"Internal server error"` and the request's id, where it was `"Internal error"` with a null id. A tool that fails still returns an error result, as before.

- **OpenTelemetry tracing, off by default.** Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or another `OTEL_*` traces exporter) and the server records a trace per MCP request: the HTTP request, one `tools/call <tool>` span per tool call, and each outbound AGS call, which carries this server's W3C `traceparent`. The tool span continues the caller's trace from the `run-apis` `headers` argument, then the request's `_meta`, then the HTTP `traceparent` header, so AGS Assistant traces now include this server's hop. While tracing is on, a caller's `traceparent`/`tracestate` in `run-apis` `headers` is replaced by this server's; with tracing off it is forwarded as before. Spans carry the tool name and `ags.operation.id` (spec, method and path template); outbound URLs drop their query string. Sampling is by trace id at `OTEL_TRACES_SAMPLER_ARG` (default 1), whatever sampled flag the caller sends. Log lines written during a traced request gain `trace_id` and `span_id`. Metrics and log export stay off. The image and `pnpm start` load the SDK with `node --import ./dist/v2/instrumentation.js`; a deployment that overrides the container command must keep that flag.

- **UGC service through the generic tools.** The UGC spec (justice-ugc-service 2.29.2, 155 operations) is now bundled, so `search-apis`, `describe-apis` and `run-apis` reach it.

- **`version.json` reports the commit.** `GET /mcp/version.json` now includes `commit`, the full hash of the commit the image was built from, so two deployments on the same version can be told apart. It comes from the `GIT_COMMIT` Docker build argument, which CI sets, and is left out when that is empty.

### Changed

- **MCP TypeScript SDK v2 (AFT-174).** The server moves from `@modelcontextprotocol/sdk` 1.x to the v2 packages (`@modelcontextprotocol/server`, `client`, `core` and `node` 2.5), `@modelcontextprotocol/ext-apps` to 2.2 and `zod` to 4.2. Tools, prompts, resources and auth work as before. Clients can see two differences:
  - A call to a tool that doesn't exist now returns a JSON-RPC protocol error (`Tool <name> not found`) instead of a result with `isError: true`, so the client's call fails rather than returning.
  - Error messages no longer start with `MCP error <code>: `. The code is still in the error's `code` field.

### Fixed

- **Hosted mode no longer mixes up tenants under concurrent requests.** The loaded OpenAPI tools, including the tenant's host, were kept in one shared slot, and a request from another tenant could replace it while the specs were loading. A `run-apis` call could then go to another tenant's host with the caller's token, or fail with "operation not found". The specs are now loaded once and shared, and each request keeps its own host. This also stops the specs being re-read whenever the tenant changes. Standalone mode was not affected.

- **Write approval works for clients on MCP 2026-07-28.** When such a client supports elicitation, a `run-apis` write without `allow` failed with an SDK error, because that revision has no server-to-client requests. The tool now returns the question as an `input_required` result, and the client asks the user and retries the call. Declining or cancelling the prompt returns `User did not allow this <METHOD> API request.` and sends nothing. Clients that cannot be prompted are still told to supply `allow`.

- **Hosted mode binds the route namespace to the tenant (AFT-116).** A request to `/mcp/<namespace>` is now rejected with `403` unless the namespace equals the leading label of the host it arrived on, and, when the token's issuer names a namespace (`https://<parent host>/<namespace>`), unless that namespace matches too. Before, only the namespace's syntax was checked, so the tools could default to one namespace while forwarding another tenant's token. The rejection happens before the token is verified and is logged as a suspicious request: `namespace_host_mismatch`, or `namespace_issuer_mismatch` for the issuer case. With the default `MCP_VALIDATE_TOKEN_ISSUER=true`, the existing issuer check usually rejects that case first and logs it as `issuer_host_mismatch`. The comparison is case-sensitive, and the base `/mcp` path and standalone mode are unchanged.

## v2026.7.0 (2026-12-10)

### Added

- **Challenge service through the generic tools.** The Challenge spec (justice-challenge-service 1.32.0, 48 operations) is now bundled, so `search-apis`, `describe-apis` and `run-apis` reach it.

### Changed

- **Bundled specs refreshed.** 22 specs updated. New operations:
  - IAM: studio domains with DNS verification, SSO domains.
  - Inventory: consuming items (admin and public).
  - CSM: pentesting and v4 app logs, including log export.
  - Platform: the latest fulfillment history of a transaction.
  - GDPR: Xbox closure certificate upload.
- **Some deprecated operations are no longer bundled:**
  - CSM: the v2 app routes. Use the newer app routes.
  - Platform: the old `fulfillment` and `fulfillment/rewards` POSTs (admin, v1 and v2). Use v3 fulfillment.
- **Social routes carry the `/social` prefix in each path.** The prefix used to sit in `basePath`. Same routes.

## v2026.4.12 (2026-12-09)

### Added

- **AMS Insights through the generic tools.** The `ams-insights` OpenAPI spec is bundled, so `search-apis`, `describe-apis` and `run-apis` reach the AMS Insights API (captures, memory, CPU, images). The bundled spec describes the next Insights API version: the capture asset-loads route, image capture readiness, and `next_steps` written as routes. The playbooks still work against an older deployment. A new playbook, "Run AMS Memory Investigation Playbook", tells the model which routes to call, in which order, and the evidence rules for a memory or hitch investigation. It also reads which assets loaded during the capture (`assets?mode=asset_loading`), and skips that step while the route is not deployed. No new tools.
- **Two more AMS Insights playbooks.** "Run AMS Build Size Review Playbook" walks the image routes (summary, class breakdown, largest assets, duplicates) to find what a server image ships that the server does not use. "Run AMS Capture Setup Playbook" checks that AMS Insights is on, reads the fleet and its image's capture readiness, and returns the CaptureSDK launch line from `settings/capture-guidance` for a chosen budget. Each AMS playbook gives the report structure to write.
- **AGS Crash Reporter through the generic tools.** The `adt-core-service` OpenAPI spec is bundled as `crashreporting`, taken from the spec pipeline (justice-codegen-sdk-spec `spec/development_main/crashreporting.json`, version 0.8.0) through `process-openapi-specs.cjs`, like the other bundled specs. `search-apis`, `describe-apis` and `run-apis` reach the Crash Reporter routes (sessions, crash groups, crashes and the crash log, FPS drops, crash limit and usage, releases, data deletions, namespace settings and the public upload routes) with the studio admin token. The AMS server crash routes are left out, as the spec pipeline leaves them out.
- **"Run Crash Investigation Playbook".** Finds the newest crash group, reads its latest crash and callstack, opens the matching code in the user's project and proposes the smallest fix. It reads the latest crash from the crash group in one call, never prints the signed log link or player details, and replaces user names and machine names in quoted callstack lines.

### Fixed

- **The AFS playbook describes the real `namespacez` rule (AFT-769).** It said the literal must be `<studio>` or `<studio>-<game>`. Athena Facade now also accepts a private-cloud game namespace that belongs to the publisher, whatever its name (athena-facade-api PR #63). The playbook says so, and tells the model what to do with `PARTITION_PREDICATE_NOT_OWNED` (stop, don't guess another namespace) and the new `503 NAMESPACE_OWNERSHIP_UNAVAILABLE` (tell the user to try again in a few minutes; don't edit or re-run the query).
- **Advertised resource URLs keep the configured path behind a trusted proxy.** When a trusted proxy supplied the host, the protected-resource `resource` and the `WWW-Authenticate` `resource_metadata` URL kept only its scheme and host. A deployment under a sub-path lost the sub-path, and a root mount lost its trailing slash, so clients enforcing RFC 9728 §3.3 discarded the metadata. Both URLs now combine the forwarded host with the path from `MCP_SERVER_URL`. `resource_metadata` also no longer gains a double slash when `MCP_SERVER_URL` ends in `/`. `authorization_servers` is unchanged.

### Changed

- **Render tools describe their data shape in text (AFT-754).** Every `render_*` result's `content[0].text` was `Rendering <chart_type> with N rows.`, which says nothing about the data on hosts without the MCP App UI (for example AGS Assistant in Slack) and gave the model no data to work with. The text now names the chart and title, then reports a code-computed shape: the value column's range with the category that holds the min and max, the first/last/peak of a time series (one sentence per series, capped at five), the both-axis range for a scatter, the value(s) copied from a row for metric/gauge/meter, or the row/column summary for a large table. Small results also get a markdown table of every row. Uncharted columns are listed, numbers are en-US-formatted, and `filters` add a "before filters" note. The text is capped at 2,000 characters, never includes SQL or `query_id`, and falls back to the old line if summarization fails. `structuredContent` is unchanged.
- **`MCP_SERVER_URL` with a query string, fragment, or credentials now fails startup.** These were accepted before and then produced broken advertised URLs. Bare origins and origins with a path are unaffected.

### Security

- **`run-apis` results mask credential headers.** The result's `request.headers` echoed the `Authorization: Bearer …` header sent downstream, so the full token reached the model's context and any transcript that stores tool output. In V1 this exposed the server-managed token, which the client otherwise never sees. `Authorization`, `Cookie`, and `Set-Cookie` now read `***REDACTED***` in the result's request headers and in the downstream response or error headers, whatever their casing and whether the caller or the server set them. The downstream request is unchanged. Response bodies are still returned as-is, so a credential in a body (for example an OAuth token response) still reaches the model.
- **V2 validates with the patched zod 4 engine (GHSA-mrhx-c7xc-m3w5).** The zod 4 upgrade left V2 importing `zod/v3`, which bundles the old v3 engine unchanged, so the array-validation memory exhaustion fixed in zod 4 was still reachable through V2's JSON bodies of up to 10 MB. V2 now validates with zod 4. In `tools/list`, output schemas inline reused subschemas instead of using `$ref`, list defaulted fields as `required`, and gain `propertyNames` and safe-integer bounds. Input schemas are unchanged. Validation error messages use zod 4's wording. The renderer bundle shrinks by about 55 KB. V1 still uses `zod/v3`.
- **The runtime moves to Node.js 24.22.1 (CVE-2026-111497).** The image was on Node.js 24.15.0, whose bundled Brotli decoder has an out-of-bounds write that can lead to remote code execution. `express.json()` decompresses `Content-Encoding: br` request bodies before authentication runs, so any client could reach the decoder. Both `Dockerfile` and `tools/oauth/Dockerfile.oauth` now build on base image `node-24:1.0.3-alpine3.23`. Request handling is unchanged.
- **JWKS discovery refuses a `jwks_uri` on a private or internal address.** The private-address guard covered the discovery document's URL but not the `jwks_uri` it returned, and with `ALLOW_CROSS_DOMAIN_JWKS=true` that URL was checked only for HTTPS. In hosted mode the discovery origin follows the request host, so a caller could steer the server's key fetch to an internal HTTPS address. The returned `jwks_uri` now goes through the same guard, whether the flag is on or off. Cross-domain behavior is otherwise unchanged.

## v2026.4.11 (2026-10-06)

### Added

- **`MCP_READ_ONLY` switches the server to read-only mode (AFT-254).** Set `MCP_READ_ONLY=true` to allow only GET operations. `run-apis` refuses any other method before asking the user for consent, where it used to ask for approval and then fail with "operation not found". The dashboard's pin, edit, remove, and refresh actions fail with a `READ_ONLY` code instead of a misleading `PINNED_QUERIES_UNAVAILABLE`. Reads are unaffected.

  `MCP_READ_ONLY` replaces `INCLUDE_WRITE_REQUESTS`, which has the opposite polarity. The old variable is still honored when `MCP_READ_ONLY` is unset. When both are set, `MCP_READ_ONLY` wins and startup logs a warning if they disagree. V1 reads only `INCLUDE_WRITE_REQUESTS`.

## v2026.4.10 (2026-10-06)

### Fixed

- **Tools with an `outputSchema` no longer fail client-side in Claude Desktop.** The MCP SDK converts zod v3 schemas with zod-to-json-schema, which stamps `"$schema": "http://json-schema.org/draft-07/schema#"` on every generated schema. Claude Desktop validates `outputSchema` with a 2020-12-only validator and refused to call `search-apis`, `describe-apis`, `run-apis`, `get_token_info`, and every other tool declaring one, before the request reached the server. `tools/list` now omits `$schema` from each `outputSchema`: spec-compliant clients read 2020-12, draft-07 validators fall back to their own default, and the schemas use only keywords that mean the same in both. The payload is otherwise unchanged. `inputSchema` still carries the draft-07 marker; no client is known to reject it.

## v2026.4.9 (2026-09-02)

### Added

- **AFS query submissions carry request provenance (AFT-119).** A query submitted through this server now tells the Athena Facade which artifacts produced it, so the query corpus can be attributed to the revisions in play when a query was generated. `User-Agent` carries `ags-api-mcp-server/<version>` plus a `(MCP-Client <name>/<version>)` marker when the calling client is known; `X-Ab-AFS-Metadata` carries `playbook="<sha256 of the served playbook>"` and `context="<the catalog version this session read>"`. Both are sent only on the AFS endpoints that execute SQL — `POST .../queries` and `POST .../pinned-queries/{id}/refresh`.

  Provenance is telemetry and fails open in every direction. The facade rejects a whole submission with `400` on a malformed or over-cap value, so each value is re-normalized at the point it leaves and dropped if it does not fit; an unavailable playbook asset costs the playbook member and nothing else. Caller-supplied `X-Ab-AFS-Metadata` is stripped on every request and every transport — a caller cannot assert its own attribution — and the catalog version is keyed by namespace, so a session that reads one namespace's catalog never stamps another namespace's query with it.

  On V2 the `User-Agent` is now server-controlled on all downstream calls, replacing the previous "caller-supplied wins" behaviour. V1 (stdio) keeps the old contract.

  Client identity is a known gap until the MCP SDK speaks revision `2026-07-28`, which carries it on every request in `params._meta`. That path is already read and preferred; until clients send it, a temporary session-scoped bridge supplies the value. See AFT-215.

  **That bridge is in-process, and the `context` member depends on it too.** The catalog read and the query submit are separate requests, so both members are populated only when those requests reach the same replica — which the documented deployment model (horizontal scaling, no session affinity) does not guarantee. A deployment running more than one replica without affinity will see both attributed intermittently: absent, never wrong, and never a failed query. Sticky sessions are what make attribution reliable until AFT-215 removes the bridge.

### Fixed

- **A missing playbook asset no longer costs a directory read and a log line on every MCP request.** Only a successful load was cached, so in the reachable "no playbook shipped" state (the build copies assets with `|| true`; the Dockerfile ships only `dist`) every POST re-read the playbook directory and logged the failure — on every method, including the `initialize` and `tools/list` calls that have no bearing on AFS, making log volume scale with total traffic rather than with the condition. A failed load is now cached for a 60-second window, which still lets a transient `readdir` error recover on its own, and the per-request warning in the MCP route is gone since the load site already reports the cause once per window.

## v2026.4.8 (2026-08-14)

### Fixed

- **Hosted deployments advertise the tenant's issuer, not the configured one.** v2026.4.7 moved `authorization_servers` off the request host and onto `AB_BASE_URL`. That is correct for a standalone deployment, which points at one AGS environment, and wrong for a hosted one: a single hosted deployment fronts every environment, so `AB_BASE_URL` there names no particular tenant and applies only to requests arriving without a trusted host. Tenants on a subdomain were sent to `https://development.accelbyte.io/{namespace}` to log in — a working authorization endpoint for the wrong environment. Standalone and Private Cloud deployments, where the configured value is the environment, were unaffected.

  In hosted mode the issuer is now read per request from the authorization-server document on the tenant host the client reached, and republished verbatim. RFC 8414 §3.3 has the client rebuild the discovery URL from the advertised identifier and reject the answer unless `issuer` comes back identical, so that document is the only source that always matches — including the two forms no rule derives from the request alone: `https://{env}/{namespace}` for a client that reached `https://{namespace}.{env}`, and `https://{env}` at the root document.

  A read issuer is republished only when it names the host the client reached or a parent domain of it, with the namespace as its only path segment and no query, fragment, credentials, foreign port, or scheme change — the host↔issuer relationship `validateUrlMatchesIssuer` enforces on the token side. Anything else counts as no answer.

  When the lookup fails, discovery still answers, from the tenant host with a leading label dropped when that label is the namespace. Results are cached per discovery URL for five minutes and failures for one, and concurrent cold lookups collapse into a single fetch with a three-second timeout. `resource` is unchanged, and standalone deployments still take the issuer from `AB_BASE_URL`.

## v2026.4.7 (2026-08-10)

### Fixed

- **`authorization_servers` is now an issuer identifier, not the request host (AFT-177).** The RFC 9728 protected-resource document derived both of its URL fields from the incoming request host. That is correct for `resource`, which must match the URL the client connected to, and wrong for `authorization_servers`, whose entries are OAuth *issuer identifiers*. IAM always derives its issuer from its configured base URI, never from the request host, so on a tenant subdomain the document advertised an issuer IAM never confirms — `https://{studio}.{env}/{studio}` where IAM answers `https://{env}/{studio}`. A client inserts `.well-known` into that identifier per RFC 8414 §3, fetches, and §3.3 requires the returned `issuer` to be identical to what the URL was built from; subdomain in, apex out, no match.

  This worked only because the MCP clients in use did not enforce the issuer check. The 2026-07-28 MCP specification — now released, not a release candidate — adopts RFC 9207, binds client registrations to the issuer, and makes strict checking the norm; the current TypeScript SDK already rejects an issuer mismatch during discovery. A spec-following client therefore fails the login at discovery, before any request that would produce a diagnosable error.

  `authorization_servers` now comes from the configured `AB_BASE_URL`, plus `/{namespace}` on the namespaced route. **`resource` is unchanged and stays host-aware.** At the apex host, config-derived and host-derived produce the same string, so Private Cloud output is byte-identical; only the tenant-subdomain tier changes, and only in that one field. Token contents do not change — IAM's minting is unaffected — but studio-tier clients cache OAuth discovery per server URL and need one re-authentication.

  Two related defects fixed alongside: neither `AB_BASE_URL` nor `MCP_SERVER_URL` was trailing-slash-normalized, so a value ending in `/` produced `https://host//{namespace}` as an issuer and `https://host//mcp` as the resource — RFC 9728 §3.3 has a client discard metadata whose `resource` is not identical to the URL it requested, so that half was equally fatal; and the deployment Postman collection's four protected-resource requests asserted only `200`, so a wrong issuer would have shipped green. Both now covered. `resource` is normalized but deliberately not reduced to an origin the way the issuer is, since a deployment mounted under a sub-path legitimately carries that path.

  The `redirect`, `proxy` and `proxyRegister` discovery workarounds are the deliberate exception and keep advertising this server as the authorization server — that is the entire point of those modes, and startup config already rejects them in hosted deployments, so no multi-tenant tier is affected.

- **The `proxyRegister` discovery mode advertises a reachable registration endpoint again.** Two defects in the same path: the rewritten `registration_endpoint` was built from the raw configured `MCP_SERVER_URL` rather than the origin the protected-resource document had just named as the authorization server (and was never slash-normalized, so a configured trailing slash produced `//oauth/register`); and the rewrite ran only on a cache miss, so for the five-minute metadata TTL after the first request every client was handed the *upstream* cross-origin registration endpoint — precisely the registration this mode exists to intercept. The rewrite now runs per response, on both the cache-hit and fresh-fetch paths, against the same origin this server published as the authorization server. The configured server URL is also reduced to a true origin, so a value carrying a query or fragment can no longer corrupt either URL. A `200 application/json` upstream response whose body is not a JSON object is now rejected with `502` instead of being spread into the proxied document.

  **These modes still cannot satisfy a client that enforces RFC 9207 issuer validation, and that is inherent.** They advertise this server as the authorization server, while the document the client then fetches is IAM's and carries IAM's `issuer`, so the RFC 8414 §3.3 comparison fails. Rewriting that `issuer` would only move the failure to token validation, since IAM mints `iss` and this server does not. They remain usable only by the clients that skip issuer validation — the same clients that needed the workaround to begin with — and are rejected at startup alongside hosted mode, so no multi-tenant deployment is affected. Found while verifying AFT-177.

- **v1's `authorization_servers` carries a string rather than a metadata document, and v1's advertised issuer is now the one it validates against (AFT-178).** The v1 protected-resource endpoint put its entire authorization-server metadata object into `authorization_servers`, where RFC 9728 defines a list of issuer identifiers — a client following the spec takes the first element as a string and inserts `.well-known` into it, which is impossible given an object.

  Emitting a string alone was not enough. v1 derived the `issuer` in its RFC 8414 documents by stripping `/oauth/authorize` off the authorization URL, yielding `<base>/iam/v3` — a value no token carries and whose RFC 8414 §3 discovery URL (`<base>/.well-known/oauth-authorization-server/iam/v3`) nothing serves, so the identifier could not satisfy the §3.3 check it exists for. `issuer` now comes from the configured `JWT_ISSUER` (defaulting to the AGS base URL), which is the same value `oauth-middleware` already validated token `iss` against — so the authorization-server and OpenID discovery documents, the protected-resource identifier, and token validation finally agree. Distinct from the v2 defect above: v1 was never host-derived. v1 is not the default runtime and no client is known to have been affected.

  That issuer is now trimmed and stripped of trailing slashes, because §3.3 compares byte-for-byte and AGS IAM emits none — an `AB_BASE_URL` or `JWT_ISSUER` ending in `/` previously failed the check silently.

  **A blank issuer is now a startup error.** Trimming a whitespace-only `JWT_ISSUER` yields an empty string, and `jsonwebtoken` skips issuer validation entirely when that option is falsy — so the misconfiguration switched the `iss` check *off* rather than failing it, accepting a correctly signed token bearing any issuer. It cannot be reached by accident, since the value falls back through `AB_BASE_URL` to a non-empty default.

  A **non-empty** issuer that is unusable as an identifier — a urn, or one carrying a query, fragment, or embedded credentials — logs a startup warning and continues. That case does not fail open: jsonwebtoken exact-compares any truthy issuer, so tokens are still validated against that exact string; only OAuth discovery breaks, since no `.well-known` URL can be built from it. Refusing to start would stop a v1 stdio deployment over a value it never uses.

## v2026.4.6 (2026-08-07)

### Added

- **Outbound `run-apis` requests identify this server in the `User-Agent`.** Requests to AGS previously carried axios's default agent string, leaving MCP-server traffic indistinguishable from the SDKs and the dashboard in access logs. They now send `ags-api-mcp/<version>`. A `User-Agent` supplied explicitly through `run-apis`'s `headers` argument still wins — the default only fills a gap. Applied in shared code (`src/tools/openapi-tools.ts`), so v1 picks it up too. The product token is deliberately shorter than the package name; package, registry, and MCP `serverInfo` identity are unchanged.

### Changed

- **Documented MCP server URLs corrected for both editions.** The Public Cloud URL was published as `https://{studio}-{game}.prod.gamingservices.accelbyte.io/mcp/{studio}-{game}`. The game suffix never applied — end users are not an audience for this server, so studio admins and game admins connect to the same URL and their assigned roles decide which namespaces they reach. The correct form is `https://{studio}.prod.gamingservices.accelbyte.io/mcp/{studio}`, with the studio namespace as both subdomain and path: shared-mode deployments enforce subdomain validation, so the bare host does not serve a namespaced path. Private Cloud is now written as `https://{domain}/mcp`, since those environments are not limited to `*.accelbyte.io` and take no namespace segment. `README.md`, `INSTALL.md`, and the `server.json` registry manifest all updated.

### Fixed

- **Server identity moved off the MCP endpoint, unblocking OAuth discovery for Rust MCP clients.** `GET` on the MCP path returned `{name, version}` rather than `405`, and because that handler was also registered on the namespace-parameterised route, every `GET /mcp/<anything>` answered `200` — there was no dedicated version route, only a catch-all being read as one. rmcp (the Rust MCP SDK crate, used by Codex from v2.0 onward) opens OAuth discovery with a `GET` against the MCP URL and treats any `200` as the RFC 9728 protected-resource-metadata document; it parsed the identity body, found no `resource` field, and aborted with `Metadata error: Protected resource metadata missing required resource field` before ever issuing the `POST` that surfaces the `WWW-Authenticate` challenge. Claude Code's TypeScript SDK POSTs first and never tripped this.

  `GET` on both the MCP base path and the namespace-parameterised path now answers `405`, as MCP Streamable HTTP requires of a server offering no SSE stream there, and rmcp falls through to the path-aware well-known document as intended. Identity moved to `<MCP_PATH>/version.json`, registered ahead of the namespace route; the dot is load-bearing, because that route would otherwise shadow a tenant legitimately namespaced `version` and answer their `GET` with the very body that breaks discovery. The dedicated path matters for hosted deployments, whose ingress forwards only `/mcp*` — `/` and `/health` never reach the server. Verified end to end against Codex 0.147.0 (rmcp 3.0.0), which now reaches the IAM authorize URL.

- **`openid` and `email` dropped from the advertised `scopes_supported`.** AGS IAM rejects an authorization request carrying them, so a client that requested the advertised set verbatim got an `invalid_scope` error and had to retry without scopes. Observed against production IAM while verifying the discovery fix above. Corrected in v1 as well, whose constant feeds its authorization-server metadata and protected-resource document alike.

## v2026.4.5 (2026-08-03)

### Added

- **`observability-manager` OpenAPI spec.** Adds the whitelisted `BrokerGrafanaTokenV1` operation, auto-loading it as an MCP tool at startup.

### Fixed

- **`run-apis` debug logging no longer leaks response/request body credentials.** `sanitizeHeaders()` only redacted `Authorization`; the body was logged verbatim under `LOG_LEVEL=debug`. `sanitizeBody()` now redacts credential-shaped fields (`token`, `secret`, `password`, `credential`, `apiKey`, snake_case/camelCase variants) in both request and response bodies before logging, failing closed past its recursion depth cap. `src/logger.ts` also gained a global pino `redact` backstop. Scope: `src/tools/openapi-tools.ts` and `src/logger.ts` (v2/shared) only — v1's equivalent logging is a separate follow-up.

## v2026.4.4 (2026-07-31)

### Fixed

- **`get_token_info` reports only claims an AGS access token can actually carry.** The tool was ported from v1, which was stateful and held IAM's full token-response body (including the refresh token) in a server-side session. v2 is stateless and only ever sees the decoded access-token JWT, but the output shape carried over unchanged — so `metadata.lengthRefresh` defaulted to `0` on every call (reading as "no refresh token exists" even when the client held one), `metadata.type` was always `"unknown"`, and seven claims the token actually carries (`bans`, `jflgs`, `namespace_roles`, `parent_namespace`, `unique_display_name`, `union_id`, `union_namespace`) were silently dropped. `refresh_token`, `refresh_expires_in`, `expires_in`, `grant_type`, and `user_id` are fields of IAM's token response, not JWT claims, so the code reading them off the decoded payload never fired.

  `metadata.lengthRefresh`, `metadata.maskedRefresh`, `metadata.isRefreshExpired`, `claims.refreshExpiresIn`, `claims.expiresIn`, `claims.grantType`, and `claims.userId` are now removed rather than defaulted or left permanently empty. `metadata.type` is inferred from subject-bearing claims (`display_name`, `unique_display_name`, `union_id`) instead of the absent `grant_type`, resolving to `user_token` or `client_credentials`. The seven previously-discarded claims are now surfaced when present, and `roles`/`permissions` are optional in the output schema to match their conditional assignment (a token carrying neither previously failed output validation). Tracked as AFT-142.

## v2026.4.3 (2026-07-29)

### Fixed

- **Protected-resource metadata advertises `scopes_supported`.** The RFC 9728 `/.well-known/oauth-protected-resource` document (and its path-aware and namespace-aware variants) never listed `scopes_supported`, so an OAuth client that resolves requested scope from that metadata (the MCP SDK's fallback when the `401` challenge carries no explicit `scope` param) had no signal to request `offline_access` alongside this server's other scopes. All three route variants now advertise the full scope set, and the same gap is fixed in the confirmed-dead v1 auth code path for consistency. Tracked as AFT-141.

  **This does not resolve reports of Claude Code or Codex forcing full re-authentication roughly every hour.** A live end-to-end OAuth test against production IAM showed refresh_token issuance there is tied to the client's registered `grant_types`, not to whether `offline_access` was requested — so a client that never asked for `offline_access` could already receive a usable refresh_token. That symptom is a separately-documented, open bug class in both clients' own issue trackers, specific to the generic Dynamic Client Registration (DCR) + PKCE path this server is forced to use (see AFT-141 for the cited issues).

## v2026.4.2 (2026-07-27)

### Fixed

- **Namespaced issuers are accepted at their tenant-subdomain host.** IAM's namespaced OAuth discovery document identifies each namespace as its own authorization server with `issuer = {baseUri}/{namespace}`, and since the MCP 2026-07-28 RC authorization hardening the tokens from those grant chains carry that value in `iss`. A client connecting to the documented Shared Cloud URL (`https://{studio}-{game}.{env}/mcp/{studio}-{game}`) therefore presented an issuer naming the parent host with the namespace as a path — matching neither the exact-host rule, the sub-path rule, nor the `ALLOW_PARENT_DOMAIN_ISSUER` opt-in (which excludes issuers carrying a path). `resolveAgsHost` rejected it with `403`; with that pre-check disabled the same token was rejected with `401` by `setAuthFromToken`. MCP clients report either as credentials rejected on reconnect immediately after a successful browser login.

  `validateUrlMatchesIssuer` now also matches when the issuer's single path segment is exactly the derived host's leading label. The match is not gated on `ALLOW_PARENT_DOMAIN_ISSUER` because the label equality is self-verifying — a token minted for one namespace cannot be presented on another tenant's host. Host halves are compared case-insensitively; the issuer path segment must already be lowercase and free of `_`, since JWT `iss` is not case-normalized (RFC 7519 §2) and IAM namespaces are alphanumeric with hyphens.

  **This is a structural host↔issuer check, not authentication.** Completing a login on a tenant-subdomain host additionally requires `ALLOW_CROSS_DOMAIN_JWKS=true`: discovery against `{namespace}.{baseHost}` returns a `jwks_uri` on the parent host, and the default same-host check rejects it — so a deployment missing that flag still 401s at signature verification after this change. As of this release the namespaced issuer is live on internal environments only; production IAM has not picked up the hardening yet, so tokens there still carry the bare `{baseUri}` issuer and continue to rely on `ALLOW_PARENT_DOMAIN_ISSUER`.

## v2026.4.1 (2026-07-17)

### Fixed

- **OAuth discovery advertises path-aware protected-resource metadata.** The `WWW-Authenticate` challenge and the RFC 9728 well-known documents now preserve the full MCP resource path (e.g. `/mcp/{namespace}` → `/.well-known/oauth-protected-resource/mcp/{namespace}`), so MCP clients discover the namespace-specific authorization server instead of falling back to the root issuer. The shorter backend routes remain for reverse proxies that strip the MCP path.
- **Forwarded-origin trust tightened.** `deriveBaseUrl` honors `X-Forwarded-*` headers only when Express's compiled `trust proxy` check confirms the connecting peer is trusted (`TRUST_PROXY`); direct and untrusted hosted requests keep the configured public MCP / authorization-server URLs, so a spoofed `X-Forwarded-Host` cannot steer the URLs OAuth clients fetch.
- **`MCP_PATH="/"` no longer produces double-slash discovery URLs.** A root-mounted MCP path contributes no path segment when building the namespaced route (`/:namespace`, previously the unreachable `//:namespace`) and the advertised `resource_metadata` / `resource` URLs, so namespace routing and OAuth discovery work when the server is mounted at the web root.
- **Forwarded-port omission is now scheme-aware.** `deriveBaseUrl` drops `x-forwarded-port` only when it matches the resolved protocol's default (443 for `https`, 80 for `http`) instead of unconditionally dropping both, so a proxy chain that terminates TLS on port 80 (or plain HTTP on 443) still publishes a reachable URL.

## v2026.4.0 (2026-07-13)

### Added

- **Registered with the MCP registry.** A `server.json` manifest (`io.github.AccelByte/ags-api-mcp-server`) declares the hosted Shared Cloud and Private Cloud streamable-http remotes, so the server is discoverable via `registry.modelcontextprotocol.io`.
- **`server.json` version auto-syncs from `package.json`.** A `sync-server-version.js` step at the front of `pnpm build` rewrites the manifest version to match, and fails the build if `server.json`'s description is empty or exceeds the registry schema's 100-character cap — a version bump can no longer ship a stale or invalid manifest.

### Changed

- **OpenAPI specs refreshed from `justice-codegen-sdk-spec` (`095a09a127`).** All 21 bundled specs under `openapi-specs/` (including `iam`, `platform`, `social`, `inventory`, `session`, `csm`, `gdpr`) re-synced from the upstream codegen spec.
- **Relicensed under Apache-2.0.** Added top-level `LICENSE` and `NOTICE`, plus SPDX headers across the source tree.

## v2026.3.9 (2026-07-03)

### Changed

- **`afs.json` OpenAPI spec synced to athena-facade-api `0.7.0`** (build `7201785`), from `0.5.0`. This is what makes the v2026.3.8 pin-edit feature actually work: the bundled spec now defines `PATCH /afs/v1/admin/namespaces/{namespace}/pinned-queries/{id}` (`AdminUpdatePinnedQuery`) plus its `pinnedQueryUpdateBody`/`pinnedQueryResponse` schemas, so `update_pinned_query` → `updatePin` resolves via `runApi`/`findOperation` and issues a real `PATCH`. Previously the shipped bundle predated this op, so every resize/rename failed and rolled back with `PINNED_QUERIES_UNAVAILABLE` — the resize items and click-to-edit title rendered but could never succeed.

### Added

- **Spec-resolution guard test.** A new `pinned-queries.spec-resolution.test.ts` builds a real `OpenApiTools` over the actual bundled `openapi-specs/` and asserts every operation the pinned-queries provider issues — `GET`/`POST` list-create, `PATCH`/`DELETE` `{id}`, and `POST {id}/refresh` — resolves via `describeApi`/`findOperation` (and pins the PATCH `operationId` to `AdminUpdatePinnedQuery`). Every other pinned-queries test mocks at the `runApi` boundary and so can't catch provider↔spec drift; this test would have failed CI on the missing PATCH op instead of shipping a broken feature.

### Fixed

- **Click-to-edit pin title is now keyboard-accessible.** The editable `<h2>` gains `role="button"`, `tabindex="0"`, and an Enter/Space `keydown` handler that opens the same inline editor a click does (Space's default page-scroll is prevented) — previously rename was pointer-only, unreachable for keyboard/AT users, unlike the natively-operable Wider/Narrower `<button>`s.
- **A pin edit no longer fabricates `position: 0`.** `update_pinned_query` fell back to a hardcoded `0` when a facade `PATCH` response omitted `position`, which could silently reorder a renamed pin to the front of the grid. It now falls back to the caller-requested `position` (undefined for a title/span-only edit) and leaves `position` unset otherwise, so an unrelated edit can't assert a position the pin never had. `recordToMeta`'s position argument is now an optional fallback rather than a required index. (The `0.7.0` facade does echo `position` on the happy path; this hardens the omitted-field case.)
- **`position` on `update_pinned_query` documented as forward-looking.** The input field is accepted by the backend but wired to no renderer chrome yet (only title/span have UI affordances); a schema comment now flags it model-facing-only and notes a future reorder UI must give it the same optimistic-apply + rollback + server-reconcile handling span/title have.

## v2026.3.8 (2026-07-01)

### Added

- **Edit pinned queries from the dashboard (resize + rename).** A live pin's layout width is now user-editable via **Wider**/**Narrower** items in the card's kebab menu (a `+`/`−` step on the fullscreen 12-column grid, disabled at the 1/12 bounds), and its title via **inline click-to-edit** (a sandboxed webview blocks `window.prompt`, so the editor is an in-DOM input — Enter/blur commit, Escape cancels). Both persist to the facade through a new app-only `update_pinned_query` tool (→ `PATCH .../pinned-queries/{id}`), are applied **optimistically** and rolled back on failure, and are gated on the shared load guard so an edit can't interleave with a refresh/reload. Two new overflow chromes (`grow`/`shrink`), a `resize.ts` chrome module, and an `update` binder entry (`IntentType` gains `"update"`). **Static/snapshot pins are read-only** — they have no durable downstream row, so a snapshot's width/title is changed by re-prompting the model to re-open the dashboard (consistent with production being live-only).
- **Pinned-query provider gains `updatePin`** (`tools/providers/pinned-queries.ts`) — a partial `PATCH` proxy (`title`/`span`/`position`, only supplied fields sent). Requires facade **≥ 0.7.0** (`AdminUpdatePinnedQuery`); a build whose bundled `afs.json` predates it degrades with the usual `PINNED_QUERIES_UNAVAILABLE` error.

### Changed

- **`BUNDLE_VERSION` bumped to `1.7.0`** for the new edit affordances (cache-bust convention on a renderer change; no render-payload schema field changed). `PinMeta` gains a `span` field so the resize chromes can read the current width for the step + bound state.

## v2026.3.7 (2026-06-26)

### Changed

- **Pins now source by `query_id` instead of client-supplied SQL.** The whole save path — the standalone **Pin** button, the pin chrome, and the `pin_query` tool — forwards the facade `query_id` as the pin's source key; the backend re-sources `sql`, `database`, and `namespace` from the durable query row, so the model can't hallucinate them and refresh runs against the right Athena database (fixes a refresh-DB bug where a pin could re-run against the wrong database). `sql` is dropped as a trusted client input on create (still returned read-only for display), and a result is pinnable only when it carries a `query_id` — `direct` snapshots already had none, so the pinnable set is unchanged.
- **`afs.json` OpenAPI spec refreshed** for the above. `sql` is dropped from the required pin fields, `query_id` is documented as the preferred cache pointer (the facade sources `sql`/`database`/`namespace`/`moving_window`/`reasoning` from it), and a display-only `moving_window` field is added to the query, pin, and result schemas.

### Added

- **Rolling-window pins carry an authoritative `moving_window` flag.** The model declares `moving_window` at submit; it persists on the durable query row, travels with the `query_id`, and drives the dashboard's "re-scans a sliding range" caption. The old SQL regex heuristic is demoted to a fallback that fires only when the stored flag is absent (a legacy pin, or one whose durable row aged out), and the flag survives a refresh even when the refresh response omits it.
- **AFS playbook documents rolling vs snapshot windows.** `afs.md` adds a rolling-vs-snapshot decision to the pre-submit checklist — confirm with the user whether a relative time bound ("last 30 days") should be a frozen snapshot or a rolling window before writing the SQL, since the two behave differently once pinned — and documents the new `reasoning` and `moving_window` submit-body fields.

### Fixed

- **`moving_window` flag now survives every refresh path.** The single-pin `refresh_pinned_query` tool and the stale/error cards built by `refresh_all_pinned` now carry the stored `moving_window` flag, matching the batch-refresh and load paths. Previously these two paths dropped it, so a rolling-window pin's caption could silently revert to the SQL-heuristic fallback after a single refresh or a partial (quota-stopped) refresh-all.
- **`BUNDLE_VERSION` bumped to `1.6.0`** for the `query_id` field added to every render output schema (via `CommonEnvelopeFields`) — the app-shell asserts host-advertised version == bundle version, so a new payload field requires the bump. The `open_dashboard` tool description no longer lists `sql` as a pin field, since it's re-sourced from `query_id` rather than trusted as client input.

## v2026.3.6 (2026-06-25)

### Added

- **Dashboard home surface for the analytics MCP App.** The renderer resource gains a second mode (`chart_type:"dashboard"`) alongside single-result rendering: a usage header (monthly + lifetime Athena spend) plus a grid of **pinned queries**. A pin stores **SQL (source of truth) + last `query_id` (cache pointer) + render spec (`render_tool` + opaque `render_options`)** — never rows. New tools: `open_dashboard` (model-facing, returns a metadata-only `dashboard` payload bound to `ui://renderer/index.html`) and app-only `load_dashboard` / `get_quota_usage` / `pin_query` / `unpin_query` / `refresh_pinned_query` / `refresh_all_pinned`. A **Pin** button is injected into single-result charts so the user can keep one on the dashboard. `define.ts` now exposes a render-tool registry (`buildPinRenderOutput`) so any of the 16 charts rebuilds from a stored pin. `BUNDLE_VERSION` bumped to `1.4.0`. See `docs/ARCHITECTURE.md` (Analytics & Visualization → Dashboard).
  - **Column-span layout.** Each pin takes an optional `span` (integer 1–12, clamped; default 4) on a fixed **12-column** fullscreen grid (fixed-height cards, body scrolls inside); compact/inline and containers under 720px collapse to a single column.
  - **Open never re-runs SQL** — `load_dashboard` resolves cached results only (existing `GET .../queries/{id}` path); an expired/absent `query_id` shows a _stale_ card ("click Refresh"), so a dashboard of moving-window queries can't bill on every open. **Refresh is the only re-run path** and is always an explicit user click; refresh-all is budget-gated and stops on `429`.
  - **Restart-survivable & abuse-resistant** — the widget self-loads via `load_dashboard` on mount and on focus (reconstructs even if the host evicted the result via compaction); sizing reads `containerDimensions.height` (fixed body, scroll inside); all card text is set via `textContent`, `render_options` is re-validated against the chart schema in both server and bundle, and each card renders in its own `try/catch` so a hostile pin can't execute or blank the grid.
  - Pin persistence lives downstream in athena-facade-api (a `.../pinned-queries` resource owning create/list/delete/refresh, submit→poll, and auto-heal); the MCP server stays a stateless proxy (`tools/providers/pinned-queries.ts`). Until that ships, open/load/usage work against existing endpoints (model-held pins) and the save/refresh tools degrade with a clear `PINNED_QUERIES_UNAVAILABLE` error.
- **AFS playbook gains a pre-submit cost estimate.** `afs.md` step 4 now documents `POST /afs/v1/admin/namespaces/{namespace}/queries/estimate` (`AdminEstimateQuery`) — a side-effect-free dry run that returns `estimated_cost_usd`, `estimated_bytes_scanned`, `pricing_rate_usd_per_tb`, and a `would_exceed_quota` flag without executing the query or reserving quota. Guidance steers the model to estimate before large or open-ended queries, to read the byte figure as a full-scan _ceiling_ (it ignores partition pruning and column projection, so the actual bill is usually far lower) rather than quote it as the price, and to confirm with the user — or narrow the query — when the estimate is non-trivial or `would_exceed_quota` is set.
- **AFS playbook documents pinning & the dashboard.** `afs.md` gains a _Pinning & the dashboard_ section and folds pinnability into the provider choice (steps 5/7): only `facade` results carry a **Pin** button — `direct` snapshots can't be pinned (no `query_id`, never refresh) — so dashboard-worthy results (a recurring KPI, a chart the user will revisit) should be rendered via `facade` even when small. Clarifies that pinning is the user's UI action while `open_dashboard` is the model's, and that open/reload only resolve cached results (refresh is the sole billable re-run).

### Changed

- **`afs.json` OpenAPI spec refreshed** from athena-facade-api `0.5.0` (build `bb3b0bb`). Adds the pinned-queries resource (`AdminListPinnedQueries` / `AdminCreatePinnedQuery` / `AdminDeletePinnedQuery` / `AdminRefreshPinnedQuery`) and the query cost-estimate endpoint (`AdminEstimateQuery`); no operations removed. The dashboard's pin save/refresh tools, written against these endpoints, now resolve and call them directly instead of degrading at `runApi` lookup time.
- **Pinned-query availability docs corrected** now that the endpoints ship in the bundled spec. `docs/ARCHITECTURE.md` and `tools/providers/pinned-queries.ts` no longer describe `runApi` rejecting these at lookup; `PINNED_QUERIES_UNAVAILABLE` now denotes only a server build whose bundled spec predates the endpoints, while a deployed-but-erroring facade returns an HTTP error that `load_dashboard` degrades on (inline pins + notice).

## v2026.3.5 (2026-06-04)

### Changed

- **AFS playbook gains table-discovery and SQL hints.** `afs.md` now documents the `/tables` filter interface (`query` substring match, `offset`/`limit` paging) and steers the model to probe the table family the context names rather than guessing event names. Adds a sibling-table caution (check success/failure and direct vs. third-party/platform splits, and `UNION` when a metric like DAU spans them, to avoid silently undercounting platform logins), a timestamp-casting nudge (reach for `from_iso8601_timestamp()` when a `CAST(... AS DATE)` errors on ISO-8601 string columns), the average-over-window vs. average-over-active-days ambiguity for metrics like DAU, and a note that `get_token_info` resolves the caller's namespace as a default while still deferring to an explicit sub-namespace.
- **`afs.json` OpenAPI spec refreshed** from athena-facade-api `0.4.0` (build `c1146ae`). The `/tables` `database` query param is now optional — the facade backfills the configured default when omitted, so `run-apis` no longer blocks valid calls that leave it off. Context update/delete permission scopes relaxed from `QUERY [UPDATE]` to `QUERY [READ]`, and `body` dropped from the required fields on context create/update.

## v2026.3.4 (2026-06-03)

### Changed

- **AFS spend-budget rendering rules expanded.** The budget check now reads `quota/usage` alone (it already reports `null`-vs-set caps for both the monthly and lifetime dimensions, so the separate `quota/monthly-limit` GET was redundant), and `afs.md` gains a cap matrix plus `render_meter`/`render_metric` label conventions. Added guidance on 2-decimal USD rounding, the `direct` provider (quota returns plain JSON, not a pollable `query_id`), over-limit visualization (omit `color` so the meter auto-recolors to the danger token), and zero-projection handling. The cap-mutation (`PUT`) reference was removed.
- **AFS query submission and provider guidance clarified.** `afs.md` now states the `POST /queries` body fields (`sql`, `database`, `max_rows`, `wait_ms`) up front, and reframes the `direct`/`facade` provider choice as a data-fidelity decision: `direct` routes the result set through the model and is reproduced verbatim (reserve for small results), while `facade` is source-fetched by `query_id` (prefer for substantial sets). Notes that fast-path `query_id`s may `404` when polled, so the provider path must be chosen before submitting.

## v2026.3.3 (2026-06-02)

### Added

- **AFS Analytics Context playbook.** New `assets/playbooks/afs-context.md` for authoring/editing the analytics context catalog via `render_text_editor` — covers merge order (`order` relative to the embedded base), optimistic concurrency (`If-Match`), field constraints (`name` pattern, `kind` enum, `table_refs`, `order`), and `CONTEXT_*`/backend error handling. `afs.md` gains a spend-budget section (read the quota and show it with `render_meter`), the `namespacez` partition-predicate requirement, and a cross-reference to the context playbook.

### Changed

- **`render_text_editor` round-trips edits back to the model.** As an input tool its value originates in the webview, so user edits now travel back through two stateless channels: silent auto-sync (debounced ~1.5s push into the model's context via `ui/update-model-context`, read back through the host's widget context — `read_widget_context` on Claude Desktop, surfaced automatically elsewhere) and an explicit **Send to chat** button (`ui/message`). Pending edits flush on fullscreen-exit/teardown and on `pagehide`/`visibilitychange` so the last keystrokes aren't lost. The server stays stateless — nothing is stored. See `docs/ARCHITECTURE.md#render-tools`.
- **Render tool descriptions are now domain-agnostic.** The generic `render_*` tools no longer hard-code AFS/Athena specifics — dropped "Athena Facade", "query_id+namespace", "ideal for usage limits", and the context-API example; `provider="facade"` is described generically as re-fetching server-side results by reference. Provider enum names and the AFS-specific facade provider implementation are unchanged (prose only); AFS specifics now live solely in the playbooks.
- **`afs.json` OpenAPI spec refreshed** from `development_main`, adding the contexts and quota operations.

### Fixed

- **Docker image builds natively instead of under QEMU.** The builder stage is pinned to `$BUILDPLATFORM` so `pnpm run build` runs on the native platform; emulated builds crashed esbuild (vite) with "The service was stopped" on `render-schemas.ts`. Build output and production deps are pure JS, so artifacts remain valid for the target-platform runtime stage.
- **AFS playbook correctness.** Context update is `PUT` (`AdminUpdateContext`), corrected from `PATCH`; the pre-submit checklist now requires the `namespacez` partition filter (omitting it returns `400 MISSING_PARTITION_PREDICATE`, and the column spelling is distinct from the URL `{namespace}`); `afs.md` now states the `athena-facade-poc` spec identifier up front so `run-apis` calls don't guess it from the URL; added a "when a call fails unexpectedly" note steering to `describe-apis`/`search-apis` before assuming a backend bug.

## v2026.3.2 (2026-05-29)

### Added

- **Playbooks: markdown prose loaded as MCP prompts.** Drop `*.md` files into `assets/playbooks/` and each is registered as its own MCP prompt (no arguments) plus a fetchable resource, so it appears directly in the host's slash-command menu under a derived title — no indirection or typed name argument. Title precedence: YAML frontmatter `title:` at the top of the file → first H1 (with a trailing " Playbook" stripped) → filename. The final menu entry reads `Run <topic> Playbook`. Use them to ship persona, guidance, or instructions the user can invoke by name.
- **New `render_text_editor` tool.** The first _input_ render tool — not provider-backed. Loads an editable document into the webview (CodeMirror 6) with syntax highlighting and a language picker (`markdown`/`json`/`yaml`/`javascript`/`text`), plus a markdown preview. Fullscreen shows the editor; inline/pip shows a preview (rendered markdown, or read-only highlighted code with folding), driven by `hostContext.displayMode` with a `requestDisplayMode` toggle. The edited bytes leave the webview _verbatim_ (never regenerated by the model) via two stateless exits: `updateModelContext` (embedded resource — assistant reads it this turn) and `downloadFile` (embedded resource — a durable file that survives chat compaction), with clipboard copy as the universal fallback. Actions are capability-gated via `getHostCapabilities()`. The server stores nothing; persistence to an API (e.g. AFS `…/context`) stays downstream and model-driven. Inputs: `content` (required), optional `language` and `title`. See `docs/ARCHITECTURE.md#render-tools`.
- **New `render_meter` tool.** Renders one or more horizontal meters (progress / fill bars), one meter per row — designed for usage limits but general-purpose. `value` names the current-value column; optional `max` gives a per-row maximum (fill = `value/max`), and when omitted `value` is treated as a 0–100 percentage. Over-limit meters clamp the bar to 100% and recolor to the danger token. Optional `label`, `color` (per-meter override; defaults to the brand series palette), and `unit` columns are supported — `unit` is per-meter (shown once after the max value) so meters can carry different units. Optional `format` (`number`/`compact`/`integer`/`percent`) formats displayed values via `Intl.NumberFormat`. SVG/DOM-rendered, like the other non–Chart.js views. See `docs/ARCHITECTURE.md#render-tools`.

## v2026.3.1 (2026-05-26)

### Changed

- **Renderer charts switched from Observable Plot to Chart.js.** The seven Plot-using renderers (`render_line_chart`, `render_area_chart`, `render_bar_chart`, `render_scatter_chart`, `render_histogram_chart`, `render_box_chart`, `render_waterfall_chart`) and the `render_table` view (previously on `@observablehq/inputs`) are now backed by `chart.js` + `@sgratzl/chartjs-chart-boxplot` + `chartjs-plugin-trendline` + `chartjs-plugin-datalabels` + `chartjs-adapter-date-fns`. Net gains: responsive resize, hover tooltips with full series values, and auto-rotation/auto-skip on crowded x-axis ticks. The six SVG-rendered charts (`render_pie_chart`, `render_donut_chart`, `render_heatmap_chart`, `render_funnel_chart`, `render_gauge_chart`, `render_state_timeline_chart`) are unchanged.
- **Renderer adopts the AccelByte brand palette.** Surfaces, accents, series colors, radii (4 / 8 / 12 / pill), and elevation now match `assets/brand-guidelines/`. Dual-mode via `light-dark()` — Porcelain/White light, Vulcan/Navy dark; AccelByte Blue as the accent. Flat (radial-gradient backdrop removed).

### Removed

- **Breaking: faceting (`facet_col` / `facet_row`) removed.** No longer accepted by `render_bar_chart`, `render_line_chart`, `render_area_chart`, `render_scatter_chart`, `render_histogram_chart`, or `render_box_chart`; calls passing these fields will fail Zod validation. Chart.js has no native small-multiples support.

### Fixed

- **Renderer iframe shrinks when a foldout collapses.** The previous `html, body { min-height: 100% }` pinned the document height to the iframe's last reported size, defeating the MCP SDK's auto-resize. Removed; the iframe now correctly tracks content height in both directions.
- **Canvas color resolution.** `var()` and `light-dark()` tokens now resolve via a hidden probe element rather than `getComputedStyle().getPropertyValue()` (which returned the literal `light-dark(...)` string). Affected chart elements that handed colors to canvas `fillStyle` indirectly — alpha-suffixed area fills and the scatter trend line both rendered black under the old path.
- **`colorWithAlpha` now overrides alpha on `rgba(...)` inputs** instead of returning them unchanged, so multi-series overlap-mode area fills can't accidentally render at full opacity.
- **`render_histogram_chart` no longer throws `RangeError` on large datasets.** Manual min/max loop replaces `Math.min(...values)` / `Math.max(...values)` spread, which fails above ~65K values in V8.
- **`render_bar_chart` no longer flags the index axis as `stacked: true` on vertical bars** (was a tautology, harmless today but a latent regression risk).
- **`render_waterfall_chart` legend restored** with explicit positive/negative/total tone keys (lost in the Plot→Chart.js migration), and small steps now render with a 3px minimum height so they remain visible at any scale.
- **Pie chart in-slice labels.** White text with a thin dark outline + 16-character truncation; previously used `--color-text-on-accent` which resolved to a near-black tone in dark mode and was unreadable on most series colors.
- **Heatmap row labels.** Fixed-width label column (14rem) with `overflow-wrap: anywhere`; long URL paths previously overflowed into the first data cell.
- **README quick-install raw URL** points at the `master` branch (was `main`, which doesn't exist).

## v2026.3.0 (2026-05-25)

### Fixed

- **OAuth discovery in hosted mode**: the `WWW-Authenticate` header on `401` responses now advertises `resource_metadata` at the configured `MCP_SERVER_URL` instead of the upstream AGS host carried in `X-Forwarded-Host`. Spec-compliant MCP clients (e.g. `mcp-remote`) running on a different hostname than the AGS environment can now discover the protected-resource document and complete OAuth.
- **OpenAPI base URL resolution**: `run-apis` now prefers `AB_BASE_URL` (or the hosted-mode per-request base URL) over the OpenAPI spec's `servers` / Swagger 2 `host` metadata. Self-hosters who relied on spec-host fallback should set `AB_BASE_URL` explicitly.
- **Athena Facade fast-path rendering**: when the submit endpoint returns inline rows on the fast path, the guidance now steers callers to render with `provider="direct"` instead of polling the returned `query_id`, avoiding a guaranteed-empty facade fetch.

### Added

- **`ALLOW_PARENT_DOMAIN_ISSUER`** env var (default `false`): opt-in for AGS deployments where a single OAuth authorization server signs tokens for multiple subdomain environments (e.g. issuer `internal.gamingservices.accelbyte.io` issuing for `<env>.internal.gamingservices.accelbyte.io`). Only loosens the host-equality check; signature verification against the issuer's JWKS is unchanged. Strict-subdomain match required — bare suffix matches and issuers with paths are still rejected. See `docs/ENVIRONMENT_VARIABLES.md`.
- **Analytics and visualization MCP surface**: a new tool family for turning tabular data into charts, tables, and metrics inside MCP hosts that render app resources.
  - **15 `render_*` tools**: `render_bar_chart`, `render_line_chart`, `render_area_chart`, `render_scatter_chart`, `render_histogram_chart`, `render_box_chart`, `render_heatmap_chart`, `render_pie_chart`, `render_donut_chart`, `render_waterfall_chart`, `render_funnel_chart`, `render_gauge_chart`, `render_state_timeline_chart`, `render_table`, `render_metric`. See `docs/ARCHITECTURE.md#render-tools` for the input matrix.
  - **Two data-source providers**: `provider="facade"` reads Athena Facade query results by `query_id` + `namespace`; `provider="direct"` renders inline `data_columns` + `data_rows` (handy for the fast path and small datasets).
  - **Athena Facade (`afs`) integration**: `openapi-specs/afs.json` is loaded like any other spec and exposed through `search-apis`, `describe-apis`, and `run-apis` — no separate tool surface.
  - **`ui://renderer/index.html` MCP app resource**: single-file renderer bundle (Vite-built, memoized server-side), validated by the browser against a shared `BUNDLE_VERSION` and tagged with `_meta["ags/bundleVersion"]`.
  - **Write-op elicitation**: POST/PUT/PATCH/DELETE through `run-apis` requests user consent via MCP elicitation before executing.
  - **Operational rollback**: `MCP_RENDER_TOOLS=false` hides the entire surface without redeploying.

### Changed

- **Renderer UI polish.** Unified chart shell with shared design tokens; chart renders now expose foldout panels for the underlying SQL and result table; the footer surfaces query execution stats (duration, row count, scanned bytes); inline data sources are flagged in the chart header.
- **Hosted-server framing.** `README.md` rewritten to lead with the hosted server URL + AI-assistant install. New `INSTALL.md` is the AI-assistant-consumable install workflow (paste-and-go from `README.md`'s Quick Install).
- **Breaking: `render_scatter_chart` `label` option removed.** Use `tooltip` to surface per-point text; calls that pass `label` will fail Zod validation.
- **Documentation consolidated.** `docs/` now contains three load-bearing files plus the V1 archive: `ARCHITECTURE.md` (design, security, render tools, AFS), `DEVELOPMENT.md` (self-host, test, Docker), `ENVIRONMENT_VARIABLES.md`. README is the hosted-service entry point; `INSTALL.md` is the AI-assistant install guide. The seven `docs/v1/` files collapsed into a single archive at `docs/v1/README.md`.
- **Breaking link changes.** External bookmarks to the following paths now 404 — update them to the destinations listed:
  - `docs/V2_ARCHITECTURE.md` → `docs/ARCHITECTURE.md`
  - `docs/SECURITY.md` → `docs/ARCHITECTURE.md#security`
  - `docs/API_REFERENCE.md` → `docs/ARCHITECTURE.md#render-tools` (render-tool matrix) or MCP `tools/list` introspection (everything else)
  - `docs/DOCKER.md` → `docs/DEVELOPMENT.md#docker`
  - `docs/TESTING.md` → `docs/DEVELOPMENT.md#testing`
  - `docs/QUICK_START.md`, `docs/DOCUMENTATION_GUIDE.md` → removed (content folded into `README.md` + `docs/DEVELOPMENT.md`)
  - `docs/v1/API_REFERENCE.md`, `docs/v1/DEVELOPMENT.md`, `docs/v1/ENVIRONMENT_VARIABLES.md`, `docs/v1/OAUTH_FLOW.md`, `docs/v1/QUICK_START.md`, `docs/v1/STREAMABLE_HTTP.md` → `docs/v1/README.md`

---

## v2026.1.1 (2026-02-24) — Security VAPT Fixes

### Security

- **[CRITICAL]** JWT tokens are now cryptographically verified using JWKS instead of just decoded (AGS-MCP-001)
  - Signature verification via `jwks-client` with RS256
  - JWKS URI discovery from `.well-known/oauth-authorization-server`
  - Issuer (`iss`) claim validated against expected AGS environment
  - Caching for JWKS URIs and signing keys (10 min, configurable)
  - Pre-warming of JWKS cache on server startup
  - Returns 401 on invalid/forged tokens
- **[HIGH]** Removed user-controlled `serverUrl` parameter to prevent SSRF (AGS-MCP-002)
  - Removed from `run-apis` tool in all implementations (V1 HTTP, V1 stdio, V2 MCP)
  - Defense-in-depth private IP blocking (IPv4, IPv6, IPv4-mapped IPv6, hostnames)
  - Covers RFC 1918, CGNAT, link-local, cloud metadata, and more
- **[MEDIUM]** Structured security logging for auth failures and suspicious requests (AGS-MCP-003)
- Added configurable `TRUST_PROXY` for accurate client IP logging behind proxies
- Added `clockTolerance` (30s) to JWT verification for clock skew resilience
- Added cache size limits (max 50 entries) to prevent unbounded memory growth

### Changed

- **BREAKING:** `serverUrl` parameter removed from `run-apis` tool — use `AB_BASE_URL` env var
- Auth success logs lowered from INFO to DEBUG to reduce volume
- Auth failure logs now include request path for correlation

### Added

- `TRUST_PROXY`, `JWKS_CACHE_TTL_MS`, `JWKS_CACHE_MAX_AGE`, `JWKS_RATE_LIMIT` env vars
- `docs/SECURITY.md` — security architecture documentation
- Unit tests for JWT verification (10 tests), SSRF protection (33 tests), security logger (7 tests)

---

## v2026.1 (V2 Architecture)

### 🎉 V2 Release - Complete Rewrite

**Major architectural changes** for simpler, stateless operation:

**New Features:**

- ✨ Stateless architecture - no server-side sessions or token storage
- ✨ HTTP-only transport (stdio removed for simplicity)
- ✨ User consent via elicitation for write operations (POST/PUT/PATCH/DELETE)
- ✨ Zod schema validation for all tool inputs/outputs
- ✨ Output schemas defined for all tools
- ✨ Rate limiting middleware (1000 req/15min default, configurable via `RATE_LIMIT_MAX`)
- ✨ Instance caching for OpenApiTools and workflows
- ✨ Configurable max limits (search results, timeouts)
- ✨ Structured MCP responses (content + structuredContent)
- ✨ Better error handling with McpError and ErrorCode enums

**Infrastructure:**

- ✅ `/health` endpoint for monitoring
- ✅ `/` root informational endpoint
- ✅ SIGTERM signal handling for containers
- ✅ Graceful shutdown with timeout (10s)
- ✅ Request logging middleware
- ✅ Error handling middleware
- ✅ `express.urlencoded` support

**Removed Features (Intentional):**

- ⚠️ OAuth flow tools (`start_oauth_login`, `logout`) - client manages auth
- ⚠️ Server-side session management - fully stateless
- ⚠️ stdio transport - HTTP-only
- ⚠️ SSE streams (GET/DELETE endpoints return 405) - minimal Streamable HTTP
- ⚠️ JWKS token verification - trusts client-provided tokens
- ⚠️ Automatic token refresh - client responsibility
- ⚠️ Client credentials fallback - explicit auth only

**MCP Tools:**

- ✅ `get_token_info` - Improved with hints section, better structure
- ✅ `search-apis` - Added Zod validation, output schema
- ✅ `describe-apis` - Added Zod validation, output schema
- ✅ `run-apis` - Added user consent via elicitation

**Configuration Changes:**

- New: `MCP_PORT`, `MCP_PATH`, `MCP_AUTH`, `MCP_SERVER_URL`
- New: `OPENAPI_MAX_SEARCH_LIMIT`, `OPENAPI_DEFAULT_RUN_TIMEOUT_MS`, `OPENAPI_MAX_RUN_TIMEOUT_MS`
- Removed: All OAuth/OIDC environment variables

**Documentation:**

- 📚 New `docs/V2_ARCHITECTURE.md` - comprehensive V1 vs V2 comparison
- 📚 Updated all endpoint documentation for V2

**Migration:** See `docs/V2_ARCHITECTURE.md` for detailed migration guide.

**Why V2?** Stateless design enables simpler deployment, horizontal scaling, and eliminates session-related bugs. Perfect for containerized production environments.

---

## v2025.9

- Update OpenAPI specs.

## v2025.8.1

- Added richer token/session surfaces across `MCPServer`, `StaticTools`, and OAuth middleware, including OTP/session manager ports, refresh token reporting, and new OAuth login/logout tools on STDIO transports.
- Introduced streamable HTTP transport support with server‐mode detection, OAuth route wiring, base URL + `ADVERTISED_*` config, and exposed HTTP server status helpers.
- Expanded docs, test utilities, and example servers; reorganized docs into `docs/`, updated `env.example`, and added `tests/` with coverage for static/OpenAPI tools.
- Migrated the toolchain to pnpm, added ESLint + updated `tsconfig`, refreshed `package.json` scripts/version, and removed legacy `package-lock.json`.
- Improved logging (OpenAPI tools debug output), refactored core structure, and reordered `UserContext` fields to align with the new protocol version.
- Fixed test server env var usage and guarded streamable server startup with mode checks.
