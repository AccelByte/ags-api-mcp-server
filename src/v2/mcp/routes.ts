// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";

import type { Express, Request, RequestHandler, Response } from "express";
import { toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import {
  type AuthInfo,
  createMcpHandler,
  isLegacyRequest,
  type McpServer,
  MissingRequiredClientCapabilityError,
  ProtocolErrorCode,
  UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/server";

import setAuthFromToken, {
  parseAuthorizationHeader,
} from "../auth/middleware.js";
import { extractTokenIssuer } from "../auth/host-resolver.js";
import log from "../logger.js";
import securityLog from "../security-logger.js";
import { jsonRPCError, logError, derivePublicResourceBase } from "../utils.js";
import { getPlaybookVersion } from "./prompts/playbooks.js";
import { recallSession, rememberSession } from "./session-cache.js";
import { clientUserAgent, runWithRequestProvenance } from "./provenance.js";
import {
  DEFAULT_TENANT_PARENT_DOMAINS,
  isTenantHost,
} from "../tenant-hosts.js";
import {
  createUsageRecord,
  requestUsageFields,
  runWithUsageRecord,
} from "./usage-log.js";
import { version as serverVersion } from "../version.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Per-request client identity, introduced by MCP revision 2026-07-28.
 *
 * From that revision on, every request — `tools/call` included — carries the
 * calling client's name and version in `params._meta`, so no session state is
 * needed to attribute a downstream call. Read straight off the request body,
 * before the SDK handler sees it, so the provenance context is set for the
 * whole request.
 */
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";

function perRequestClientInfo(
  body: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(body) || !isRecord(body.params)) return undefined;
  // `_meta` is the wire name fixed by the MCP spec, not a local naming choice.
  // eslint-disable-next-line no-underscore-dangle
  const meta = body.params._meta;
  if (!isRecord(meta)) return undefined;
  const clientInfo = meta[CLIENT_INFO_META_KEY];
  return isRecord(clientInfo) ? clientInfo : undefined;
}

/**
 * Whether `createMcpHandler` will serve this request as 2025-era traffic. Uses
 * the SDK's own predicate, so the route and the handler never disagree about a
 * request's era. A failure to classify keeps the 2025-era behaviour.
 */
async function isLegacyEra(req: Request): Promise<boolean> {
  // No parsed body means no JSON was sent; the handler rejects that, and
  // classifying it would only read the raw stream for nothing.
  if (req.body === undefined) return true;
  try {
    return await isLegacyRequest(await toWebRequest(req, req.body), req.body);
  } catch (error: unknown) {
    log.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "Could not classify the MCP request's protocol era; treating it as 2025-era",
    );
    return true;
  }
}

/**
 * The client mistakes `createMcpHandler` reports through its `onerror`, as
 * messages; the other two are the error classes in `isClientMistake`. Checked
 * against every report site in SDK 2.5.0: everything else it reports there is
 * a caught exception (a throwing factory, a failed dispatch), answered with a
 * 500. Matched exactly, and anything not matched is logged as an error with
 * its stack, so a server failure is never hidden as a warning, whatever its
 * message says.
 */
const CLIENT_MISTAKE_MESSAGES = [
  /^Rejected inbound request \([a-z0-9-]+\): /,
  /^Unsupported Media Type: Content-Type must be application\/json$/,
  /^subscriptions\/listen refused: subscription limit reached \(\d+\)$/,
];

function isClientMistake(error: Error): boolean {
  return (
    error instanceof UnsupportedProtocolVersionError ||
    error instanceof MissingRequiredClientCapabilityError ||
    CLIENT_MISTAKE_MESSAGES.some((pattern) => pattern.test(error.message))
  );
}

/** The syntax a route namespace must have; checked by postHandler. */
const NAMESPACE_SYNTAX = /^[a-zA-Z0-9_-]+$/;

/**
 * The namespace a token's issuer names, if it is a namespaced tenant issuer:
 * `https://<parent host>/<namespace>`, presented at `<label>.<parent host>`.
 * Any other issuer names no namespace.
 */
function issuerNamespace(
  issuer: string,
  derivedHost: string,
): string | undefined {
  const [issuerHost, ...segments] = issuer
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "")
    .split("/");
  if (segments.length !== 1 || !issuerHost) return undefined;
  if (!derivedHost.endsWith(`.${issuerHost.toLowerCase()}`)) return undefined;
  return segments[0];
}

/**
 * Hosted mode: binds the route's `:namespace` to the tenant the request is
 * for. On a tenant host (`<namespace>.<parent>`, a subdomain of one of
 * `tenantParentDomains`) the namespace must equal the host's leading label.
 * A namespaced issuer for the host's parent (`https://<parent>/<namespace>`
 * at `<label>.<parent>`) must name the same namespace. Otherwise the tools
 * would default to one namespace while forwarding another tenant's token.
 * Other hosts (development, private clouds, custom domains) carry no
 * namespace, so any namespace is allowed there. An issuer on the host itself
 * (`https://<host>/<segment>`) is not read as a namespace: there it can name
 * the namespace the user signed in to, which may legitimately differ from the
 * one they work on, such as a publisher token used on a game namespace.
 * Runs before the token is verified, so a mismatch never sets `req.auth`.
 */
const bindRouteNamespace =
  (tenantParentDomains: readonly string[]): RequestHandler =>
  (req, res, next) => {
    const { namespace } = req.params as { namespace?: string };
    // Invalid syntax is rejected by postHandler, with its own 400.
    if (!namespace || !NAMESPACE_SYNTAX.test(namespace)) {
      next();
      return;
    }

    const derivedHost = req.ags
      ? new URL(req.ags.baseUrl).hostname.toLowerCase()
      : undefined;
    const token = parseAuthorizationHeader(req.headers.authorization)?.token;
    const tokenIssuer = token ? extractTokenIssuer(token) : undefined;

    let reason: string | undefined;
    if (!derivedHost) {
      reason = "namespace_host_mismatch";
    } else if (
      isTenantHost(derivedHost, tenantParentDomains) &&
      derivedHost.split(".")[0] !== namespace
    ) {
      reason = "namespace_host_mismatch";
    } else if (tokenIssuer) {
      const named = issuerNamespace(tokenIssuer, derivedHost);
      if (named !== undefined && named !== namespace) {
        reason = "namespace_issuer_mismatch";
      }
    }
    if (!reason) {
      next();
      return;
    }

    securityLog.suspiciousRequest({
      ip: req.ip,
      reason,
      host: derivedHost,
      tokenIssuer,
      path: req.path,
    });
    res
      .status(403)
      .json(
        jsonRPCError(
          ProtocolErrorCode.InvalidRequest,
          "Namespace does not match this host or token",
        ),
      );
  };

export interface McpRequestContext {
  agsBaseUrl: string;
  namespace?: string;
  userAgent: string;
  playbookVersion?: string;
  contextVersions?: Record<string, string>;
  sessionId?: string;
}

/** A session id we minted: opaque, and safe to echo in a response header. */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function resolveSessionId(req: Request): string {
  const supplied = req.headers["mcp-session-id"];
  const candidate = Array.isArray(supplied) ? supplied[0] : supplied;
  // Only ids matching the shape we mint are honoured. An unrecognised value is
  // replaced rather than trusted, so a caller cannot read or poison another
  // session's provenance by guessing a key.
  return candidate && SESSION_ID_PATTERN.test(candidate)
    ? candidate
    : randomUUID();
}

/**
 * Factory function type for creating MCP server instances.
 * Each call should return a new, independent server instance.
 */
type McpServerFactory = (context: McpRequestContext) => Promise<McpServer>;

interface RegisterMcpRoutesOptions {
  /**
   * The route path for MCP endpoints. Defaults to "/mcp".
   */
  path?: string;

  /**
   * Whether to enable authentication middleware. Defaults to false.
   */
  enableAuth?: boolean;

  /**
   * The default AGS base URL to use if not provided in the request context.
   */
  defaultAgsBaseUrl?: string;

  /**
   * Fallback public URL for this MCP server. Trusted reverse-proxy headers take
   * precedence so OAuth metadata URLs stay on the same public origin as the
   * MCP resource URL. Untrusted hosted request context is never used here.
   */
  mcpServerUrl?: string;

  /**
   * Whether hosted mode is enabled.
   */
  hostedMode?: boolean;

  /**
   * Allow the JWT `iss` claim to be a parent domain of the derived AGS base
   * URL. Threaded into the JWKS-verified issuer check in `setAuthFromToken`
   * so the full authentication pipeline honors the same flag as the
   * `resolveAgsHost` pre-check. Without this, enabling the flag in hosted
   * mode passes the pre-check but still 401s in the middleware.
   */
  allowParentDomainIssuer?: boolean;

  /**
   * Hosted mode: the parent domains whose subdomains carry the namespace as
   * their leading label. The route namespace is bound to the host only there.
   * Defaults to Shared Cloud's (`DEFAULT_TENANT_PARENT_DOMAINS`).
   */
  tenantParentDomains?: readonly string[];

  /**
   * If provided, `GET <mcpPath>/version.json` returns this
   * {name, version, commit} payload, without `commit` when it is unknown — the
   * only server-identity probe hosted deployments have, whose ingress forwards
   * /mcp* and so never reaches / or /health.
   */
  serverInfo?: { name: string; version: string; commit?: string };
}

/**
 * Registers MCP routes on an Express application for stateless MCP server handling.
 * Sets up POST handler for MCP requests and returns method not allowed for GET/DELETE.
 *
 * This function implements a stateless pattern where a new MCP server instance is created
 * for each request and cleaned up when the response closes. This ensures no state is
 * shared between requests.
 *
 * @param app - Express application instance
 * @param factory - Factory function that creates a new MCP server instance for each request
 */
function registerMcpRoutes(
  app: Express,
  factory: McpServerFactory,
  options: RegisterMcpRoutesOptions = {},
): void {
  const {
    path = "/mcp",
    enableAuth = false,
    defaultAgsBaseUrl,
    mcpServerUrl,
    hostedMode = false,
    allowParentDomainIssuer = false,
    tenantParentDomains = DEFAULT_TENANT_PARENT_DOMAINS,
    serverInfo,
  } = options;

  // Co-located guard: hosted mode requires a safe public fallback URL when no
  // trusted proxy origin is available. Fail at registration time rather than
  // relying solely on the far-away config.ts startup check, so test/library
  // callers also see it.
  if (hostedMode && !mcpServerUrl) {
    throw new Error(
      "registerMcpRoutes: hostedMode=true requires mcpServerUrl to be set " +
        "to the public URL clients use to reach this MCP server.",
    );
  }

  // A root MCP path ("/") contributes no path segment when building derived
  // paths. Without this, `${path}/:namespace` registers the unreachable
  // route `//:namespace` and the advertised resource_metadata URL gains a
  // double slash. auth/routes.ts applies the same rule to its path-aware
  // well-known routes.
  // Trailing slashes are stripped as well as the root case: "/mcp/" would
  // otherwise build "/mcp//:namespace" and "/mcp//version.json", which no
  // ordinary request matches. config.ts normalizes MCP_PATH too; this covers
  // callers that construct the routes directly.
  const mcpBasePath = path === "/" ? "" : path.replace(/\/+$/, "");

  const postHandler = async (req: Request, res: Response) => {
    const { namespace }: { namespace?: string } = req.params;

    // Validate namespace if present to prevent path injection
    if (namespace && !NAMESPACE_SYNTAX.test(namespace)) {
      res
        .status(400)
        .json(
          jsonRPCError(ProtocolErrorCode.InvalidRequest, "Invalid namespace"),
        );
      return;
    }

    if (enableAuth && !(req as Request & { auth?: AuthInfo }).auth) {
      const authHeader = req.headers.authorization;
      const parsed = parseAuthorizationHeader(authHeader);
      let reason = "auth_verification_failed";
      if (!authHeader) {
        reason = "missing_authorization_header";
      } else if (parsed?.scheme !== "bearer") {
        reason = "unsupported_auth_scheme";
      }
      securityLog.authFailure({
        ip: req.ip,
        reason,
        path: req.path,
      });
      // RFC 9728 inserts the protected-resource well-known path before the
      // complete MCP resource path. For example, /mcp/foundations maps to
      // /.well-known/oauth-protected-resource/mcp/foundations.
      const baseUrl = derivePublicResourceBase(
        req,
        mcpServerUrl || defaultAgsBaseUrl,
        { allowHostedContext: !hostedMode, appending: true },
      );
      const resourcePath = namespace
        ? `${mcpBasePath}/${namespace}`
        : mcpBasePath;
      const resourceMetadataPath = `/.well-known/oauth-protected-resource${resourcePath}`;

      res.set(
        "WWW-Authenticate",
        `Bearer resource_metadata="${baseUrl}${resourceMetadataPath}"`,
      );
      res
        .status(401)
        .json(jsonRPCError(ProtocolErrorCode.InvalidRequest, "Unauthorized"));
      return;
    }

    // The preferred source: present on every request once the client speaks
    // MCP 2026-07-28. Needs no session state at all.
    const requestClientInfo = perRequestClientInfo(req.body);

    // --- BEGIN AFT-215 bridge: delete once clients speak MCP 2026-07-28 ---
    // Until then, `clientInfo` arrives only on `initialize`, and this server is
    // stateless (a fresh McpServer and handler per POST), so the identity is
    // gone by the time a tool call runs. The session id below is minted by this
    // route, not by MCP: 2026-07-28 removes `Mcp-Session-Id` and instructs
    // servers not to mint or echo it. This route already serves 2026-07-28;
    // everything in this block goes away once clients speak it too.
    //
    // A 2026-07-28 request is skipped: its client never echoes the id, so a
    // minted one would be fresh on every request and recall nothing, and the
    // revision forbids sending it.
    const sessionId = (await isLegacyEra(req))
      ? resolveSessionId(req)
      : undefined;
    if (sessionId) res.setHeader("Mcp-Session-Id", sessionId);

    // Only `initialize` may assert an identity. Honouring `clientInfo` on any
    // method would let a `tools/call` restamp its own attribution per request,
    // which is neither what the 2025-era protocol does nor what the corpus
    // should record.
    const legacyClientInfo =
      req.body?.method === "initialize" &&
      isRecord(req.body?.params?.clientInfo)
        ? req.body.params.clientInfo
        : undefined;
    if (sessionId && legacyClientInfo) {
      rememberSession(sessionId, {
        clientName:
          typeof legacyClientInfo.name === "string"
            ? legacyClientInfo.name
            : undefined,
        clientVersion:
          typeof legacyClientInfo.version === "string"
            ? legacyClientInfo.version
            : undefined,
      });
    }
    const session = sessionId ? recallSession(sessionId) : undefined;
    // --- END AFT-215 bridge ---

    // The per-request envelope wins whenever it is present, so for client
    // identity the bridge above stops being consulted on its own as clients
    // migrate. It is not dead code yet: the session is also the only carrier
    // of `contextVersions` (the catalog revision an AFS query used), which the
    // 2026-07-28 envelope has no field for. A 2026-07-28 request has no
    // session, so its AFS submits carry no `context` provenance member.
    const clientName = requestClientInfo?.name ?? session?.clientName;
    const clientVersion = requestClientInfo?.version ?? session?.clientVersion;
    // Resolved before the provenance scope opens, so the value the scope stores
    // is never mutated after the fact.
    //
    // Provenance is telemetry: an unavailable playbook asset costs attribution
    // on AFS submits and nothing else. It must never fail a request — least of
    // all `initialize` or `tools/list`, which have no bearing on AFS at all.
    // An unavailable asset is logged once per retry window at the load site,
    // not here: this runs on every POST, so warning here emitted one line per
    // MCP request for what is a single deployment-wide condition.
    const playbookVersion = await getPlaybookVersion("afs");

    const context: McpRequestContext = {
      agsBaseUrl:
        req.ags?.baseUrl ||
        defaultAgsBaseUrl ||
        "https://development.accelbyte.io",
      namespace,
      userAgent: clientUserAgent(clientName, clientVersion),
      playbookVersion,
      contextVersions: session?.contextVersions,
      sessionId,
    };

    // Logged by express.ts as the `mcp` field of "Request completed"; the
    // tools/call wrapper and the core tools add to it while the request runs.
    const usage = createUsageRecord({
      serverVersion,
      clientName: typeof clientName === "string" ? clientName : undefined,
      clientVersion:
        typeof clientVersion === "string" ? clientVersion : undefined,
      ...requestUsageFields(req.body, req.headers),
    });
    res.locals.mcpUsage = usage;

    await runWithUsageRecord(usage, () =>
      runWithRequestProvenance(context, async () => {
        // One handler per POST, like the transport it replaces: its factory
        // closes over this request's context (namespace, AGS host, provenance),
        // which the SDK's own factory context does not carry. It serves MCP
        // 2026-07-28 and answers 2025-era requests statelessly. The token
        // reaches tools as ctx.http.authInfo because toNodeHandler passes
        // req.auth through.
        //
        // `maxSubscriptions: 0` refuses `subscriptions/listen` in-band: this
        // handler lives for one POST, so its event bus can never deliver an
        // event, and an accepted stream would only hold a connection open with
        // keep-alives. The servers advertise fixed lists, so well-behaved
        // clients do not ask.
        //
        // The handler's `onerror` reports both client mistakes (bad content
        // type, malformed envelope, unsupported revision, refused listen) and
        // server failures, which the SDK answers with a 500. See
        // `isClientMistake`.
        const servers: McpServer[] = [];
        const handler = createMcpHandler(
          async () => {
            const server = await factory(context);
            servers.push(server);
            return server;
          },
          {
            legacy: "stateless",
            maxSubscriptions: 0,
            onerror: (error) => {
              if (isClientMistake(error)) {
                // The stack is kept so a misclassified failure still has its
                // trail.
                log.warn(
                  {
                    handler: "MCP POST",
                    namespace,
                    error: error.message,
                    stack: error.stack,
                  },
                  "MCP request rejected by the protocol handler",
                );
              } else {
                logError(error, log, { handler: "MCP POST", namespace });
              }
            },
          },
        );
        res.on("close", async () => {
          // Best-effort teardown: a rejection here has no request left to fail,
          // and must not become an unhandled rejection, so it is settled, never
          // thrown.
          await Promise.allSettled([
            handler.close(),
            ...servers.map((server) => server.close()),
          ]);
        });
        try {
          await toNodeHandler(handler, {
            onerror: (error) =>
              logError(error, log, { handler: "MCP POST", namespace }),
          })(req, res, req.body);
        } catch (error: unknown) {
          // A last-resort guard: the handler answers its own failures with a 500
          // and reports them through its `onerror`, and `toNodeHandler` reports
          // conversion and fetch failures through its own, so this runs only if
          // writing the response itself throws.
          logError(error, log, { handler: "MCP POST", namespace });
          // toNodeHandler may already have started the response.
          if (res.headersSent) return;
          res
            .status(500)
            .json(
              jsonRPCError(ProtocolErrorCode.InternalError, "Internal error"),
            );
        }
      }),
    );
  };

  // RFC 9110 §15.5.6 requires a 405 to name the methods that ARE allowed.
  // Without it a method-aware proxy or client sees the rejection with no hint
  // that POST is the way in, and gives up instead of retrying.
  const ALLOWED_MCP_METHODS = "POST";

  // Registration order is what makes this win: Express matches first-declared,
  // and the `:namespace` pattern below would otherwise swallow it. GET does no
  // namespace validation at all — that lives in postHandler — so ordering, not
  // the /^[a-zA-Z0-9_-]+$/ rule, is the mechanism.
  //
  // ".json" is still load-bearing, for the inverse reason: a tenant namespaced
  // "version" is legal, and this route would shadow it, answering their GET
  // with 200 serverInfo — the exact body that breaks rmcp's OAuth discovery.
  // The dot makes that collision impossible.
  //
  // Name, version and commit are disclosed unauthenticated by design; gate at
  // the ingress if a deployment objects to fingerprinting.
  if (serverInfo) {
    app.get(`${mcpBasePath}/version.json`, (_: Request, res: Response) => {
      res.json(serverInfo);
    });
  }

  // Register routes for both the base path and the namespace-parameterized path
  const routePatterns = [mcpBasePath || "/", `${mcpBasePath}/:namespace`];

  // Hosted mode binds the namespace before anything else sees the request.
  const namespaceBinding = hostedMode
    ? [bindRouteNamespace(tenantParentDomains)]
    : [];

  routePatterns.forEach((routePattern) => {
    if (enableAuth) {
      app.post(
        routePattern,
        ...namespaceBinding,
        setAuthFromToken({
          defaultAgsBaseUrl:
            defaultAgsBaseUrl || "https://development.accelbyte.io",
          allowParentDomainIssuer,
        }),
        postHandler,
      );
    } else {
      app.post(routePattern, ...namespaceBinding, postHandler);
    }

    app.get(routePattern, async (_: Request, res: Response) => {
      // MCP Streamable HTTP reserves GET for server→client SSE and mandates
      // 405 where no stream is offered. This server is stateless (2025-era
      // requests are served with `legacy: "stateless"`, and 2026-07-28
      // `subscriptions/listen` is refused in postHandler), so there is never
      // one to open; going stateful means branching on
      // `Accept: text/event-stream` here.
      //
      // Never answer 200: rmcp (>= 2.0, used by Codex) opens OAuth discovery
      // with a GET on this URL and reads any 200 as the RFC 9728 metadata
      // document, aborting on the missing required `resource` field before it
      // ever POSTs and sees postHandler's WWW-Authenticate challenge.
      // Server identity lives on `<mcpPath>/version.json` instead.
      res
        .set("Allow", ALLOWED_MCP_METHODS)
        .status(405)
        .json(
          jsonRPCError(ProtocolErrorCode.InvalidRequest, "Method not allowed"),
        );
    });

    app.delete(routePattern, async (_: Request, res: Response) => {
      res
        .set("Allow", ALLOWED_MCP_METHODS)
        .status(405)
        .json(
          jsonRPCError(ProtocolErrorCode.InvalidRequest, "Method not allowed"),
        );
    });
  });
}

export type { McpServerFactory, RegisterMcpRoutesOptions };
export default registerMcpRoutes;
