// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import axios from "axios";
import express, { type RequestHandler } from "express";

import type { Config } from "../../../src/v2/config.js";
import log from "../../../src/v2/logger.js";
import { OpenApiTools } from "../../../src/tools/openapi-tools.js";
import registerMcpRoutes, {
  type McpServerFactory,
} from "../../../src/v2/mcp/routes.js";
import createServer from "../../../src/v2/mcp/server.js";
import { clearSessions } from "../../../src/v2/mcp/session-cache.js";
import { version } from "../../../src/v2/version.js";

const exporter = new InMemorySpanExporter();
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
trace.setGlobalTracerProvider(provider);

type NegotiationMode = "legacy" | "auto" | { pin: string };

const MODERN = { pin: "2026-07-28" } as const;
const EXPECTED_USER_AGENT = `ags-api-mcp-server/${version} (MCP-Client era-test-client/9.8.7)`;

const afsSpec = `openapi: 3.0.0
info: { title: Athena Facade POC, version: 1.0.0 }
servers: [{ url: https://afs.invalid }]
paths:
  /afs/v1/admin/namespaces/{namespace}/queries:
    post:
      parameters:
        - { name: namespace, in: path, required: true, schema: { type: string } }
      responses: { '200': { description: OK } }
`;

function testConfig(specsDir: string): Config {
  return {
    mcp: {
      port: 3000,
      path: "/mcp",
      serverUrl: "http://localhost:3000",
      enableAuth: false,
      enableRenderTools: true,
      allowDirectPins: true,
      authServerDiscoveryMode: "none",
    },
    openapi: {
      specsDir,
      searchLimit: 10,
      maxSearchLimit: 50,
      runTimeoutMs: 15_000,
      maxRunTimeoutMs: 60_000,
      serverUrl: "https://ags.invalid",
      includeWriteRequests: true,
    },
    runtime: { nodeEnv: "development", logLevel: "error" },
    hosted: {
      enabled: false,
      validateTokenIssuer: true,
      allowParentDomainIssuer: false,
    },
  };
}

function countSchemaKeys(value: unknown): number {
  if (Array.isArray(value)) {
    return value.reduce((n: number, item) => n + countSchemaKeys(item), 0);
  }
  if (value === null || typeof value !== "object") return 0;
  return Object.entries(value).reduce(
    (n, [key, child]) =>
      n + (key === "$schema" ? 1 : 0) + countSchemaKeys(child),
    0,
  );
}

const originalAdapter = axios.defaults.adapter;
let specsDir: string;
let httpServer: http.Server | undefined;
let downstreamHeaders: Record<string, string> | undefined;

beforeEach(async () => {
  clearSessions();
  exporter.reset();
  downstreamHeaders = undefined;
  axios.defaults.adapter = async (config) => {
    downstreamHeaders = config.headers?.toJSON() as Record<string, string>;
    // Every AFS response stamps a catalog version, as the facade does.
    return {
      data: {},
      status: 200,
      statusText: "OK",
      headers: { "x-context-version": "catalog-7" },
      config,
    };
  };
  specsDir = await mkdtemp(join(tmpdir(), "mcp-eras-"));
  await writeFile(join(specsDir, "afs.yaml"), afsSpec);
});

afterEach(async () => {
  axios.defaults.adapter = originalAdapter;
  const listening = httpServer;
  httpServer = undefined;
  if (listening) {
    await new Promise<void>((resolve) => listening.close(() => resolve()));
  }
  await rm(specsDir, { recursive: true, force: true });
});

async function serve(
  factory: McpServerFactory,
  {
    before,
    enableAuth = false,
  }: { before?: RequestHandler; enableAuth?: boolean } = {},
): Promise<URL> {
  const app = express();
  app.use(express.json());
  if (before) app.use(before);
  registerMcpRoutes(app, factory, { enableAuth });
  httpServer = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = httpServer.address() as { port: number };
  return new URL(`http://127.0.0.1:${port}/mcp`);
}

// A bare server with one tool that submits an AFS query, so a test can read
// the User-Agent the route attributes to the calling client.
function afsQueryServer(): McpServerFactory {
  const tools = new OpenApiTools({ specsDir });
  return async () => {
    const mcp = new McpServer({ name: "test", version: "1" });
    mcp.registerTool(
      "submit-afs-query",
      { description: "submits an AFS query", inputSchema: {} },
      async () => {
        await tools.runApi({
          spec: "afs",
          method: "POST",
          path: "/afs/v1/admin/namespaces/{namespace}/queries",
          pathParams: { namespace: "demo" },
        });
        return { content: [{ type: "text", text: "ok" }] };
      },
    );
    return mcp;
  };
}

async function connect(url: URL, mode: NegotiationMode): Promise<Client> {
  const client = new Client(
    { name: "era-test-client", version: "9.8.7" },
    { versionNegotiation: { mode } },
  );
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

async function callAfsQuery(mode: NegotiationMode): Promise<void> {
  const client = await connect(await serve(afsQueryServer()), mode);
  try {
    await client.callTool({ name: "submit-afs-query", arguments: {} });
  } finally {
    await client.close();
  }
}

// The `$schema` stripping and tool tracing patch SDK internals per server, so
// they are checked through the real factory and the real route.
async function assertRealServerWorkarounds(mode: NegotiationMode) {
  const config = testConfig(specsDir);
  const url = await serve((ctx) => createServer("test", "1", config, ctx));
  const client = await connect(url, mode);
  try {
    const { tools } = await client.listTools();
    assert.ok(
      tools.some((tool) => tool.outputSchema),
      "some tools declare an outputSchema",
    );
    assert.equal(
      countSchemaKeys(tools.map((tool) => tool.outputSchema)),
      0,
      "no outputSchema carries $schema",
    );
    await client.callTool({ name: "get_token_info", arguments: {} });
  } finally {
    await client.close();
  }
  await provider.forceFlush();
  const spans = exporter
    .getFinishedSpans()
    .filter((span) => span.name.startsWith("tools/call"));
  assert.deepEqual(
    spans.map((span) => span.name),
    ["tools/call get_token_info"],
  );
}

describe("MCP route protocol eras", () => {
  test("serves a client pinned to 2026-07-28", async () => {
    const client = await connect(await serve(afsQueryServer()), MODERN);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["submit-afs-query"],
      );
    } finally {
      await client.close();
    }
  });

  test("attributes a 2026-07-28 call from params._meta", async () => {
    await callAfsQuery(MODERN);
    assert.equal(downstreamHeaders?.["User-Agent"], EXPECTED_USER_AGENT);
  });

  test("mints Mcp-Session-Id for 2025-era requests only", async () => {
    const url = await serve(afsQueryServer());
    const sessionHeaders: Record<string, string | null> = {};
    for (const [era, mode] of [
      ["legacy", "legacy"],
      ["modern", MODERN],
    ] as const) {
      const client = new Client(
        { name: "era-test-client", version: "9.8.7" },
        { versionNegotiation: { mode } },
      );
      const transport = new StreamableHTTPClientTransport(url, {
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          sessionHeaders[era] = response.headers.get("mcp-session-id");
          return response;
        },
      });
      await client.connect(transport);
      await client.listTools();
      await client.close();
    }
    assert.ok(sessionHeaders.legacy, "a 2025-era response carries one");
    assert.equal(sessionHeaders.modern, null, "a 2026-07-28 response does not");
  });

  test("still serves and attributes 2025-era clients", async () => {
    // Attributed through the session-cache bridge, as before.
    await callAfsQuery("legacy");
    assert.equal(downstreamHeaders?.["User-Agent"], EXPECTED_USER_AGENT);
  });

  test("serves and attributes an auto-negotiating client", async () => {
    await callAfsQuery("auto");
    assert.equal(downstreamHeaders?.["User-Agent"], EXPECTED_USER_AGENT);
  });

  for (const [era, mode] of [
    ["2026-07-28", MODERN],
    ["2025-era", "legacy"],
  ] as const) {
    test(`the real server strips $schema and traces tool calls (${era})`, async () => {
      await assertRealServerWorkarounds(mode);
    });
  }

  test("the real server advertises fixed lists and refuses subscriptions/listen", async () => {
    const errors = mock.method(log, "error", () => {});
    const warnings = mock.method(log, "warn", () => {});
    const config = testConfig(specsDir);
    const url = await serve((ctx) => createServer("test", "1", config, ctx));
    const client = await connect(url, MODERN);
    try {
      const capabilities = client.getServerCapabilities();
      assert.equal(capabilities?.tools?.listChanged, false);
      assert.equal(capabilities?.prompts?.listChanged, false);
      assert.equal(capabilities?.resources?.listChanged, false);
      // Refused in-band before the ack, so this settles at once instead of
      // holding a stream open.
      await assert.rejects(
        client.listen({ toolsListChanged: true }, { timeout: 5_000 }),
        /Subscription limit reached/,
      );
      assertLoggedAsClientMistake(
        errors,
        warnings,
        /^subscriptions\/listen refused: /,
      );
    } finally {
      await client.close();
      errors.mock.restore();
      warnings.mock.restore();
    }
  });

  test("a 2026-07-28 tool call sees the token and the URL's namespace", async () => {
    let seen: { token?: string; namespace?: string } | undefined;
    const url = await serve(
      async (requestContext) => {
        const mcp = new McpServer({ name: "test", version: "1" });
        mcp.registerTool(
          "whoami",
          { description: "echoes the caller", inputSchema: {} },
          async (
            _: Record<string, unknown>,
            ctx: { http?: { authInfo?: { token?: string } } },
          ) => {
            seen = {
              token: ctx.http?.authInfo?.token,
              namespace: requestContext.namespace,
            };
            return { content: [{ type: "text", text: "ok" }] };
          },
        );
        return mcp;
      },
      {
        enableAuth: true,
        // Stands in for the bearer-token middleware, which sets `req.auth`.
        before: (req, _res, next) => {
          (req as typeof req & { auth?: unknown }).auth = {
            token: "token-123",
            clientId: "client",
            scopes: [],
          };
          next();
        },
      },
    );
    const client = await connect(new URL(`${url}/demo-ns`), MODERN);
    try {
      await client.callTool({ name: "whoami", arguments: {} });
    } finally {
      await client.close();
    }
    assert.deepEqual(seen, { token: "token-123", namespace: "demo-ns" });
  });

  test("a 2026-07-28 request without a token gets 401", async () => {
    const url = await serve(afsQueryServer(), { enableAuth: true });
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "era-test-client",
              version: "9.8.7",
            },
          },
        },
      }),
    });
    assert.equal(response.status, 401);
    assert.match(
      response.headers.get("www-authenticate") ?? "",
      /^Bearer resource_metadata=/,
    );
  });

  // Pins a known gap: a 2026-07-28 client has no session, and the catalog
  // version only travels between tool calls in the session.
  for (const [era, mode, expected] of [
    ["2025-era", "legacy", true],
    ["2026-07-28", MODERN, false],
    ["auto", "auto", false],
  ] as const) {
    test(`a later AFS submit ${expected ? "carries" : "lacks"} the catalog version (${era})`, async () => {
      const client = await connect(await serve(afsQueryServer()), mode);
      try {
        for (const submit of ["first", "second"]) {
          downstreamHeaders = undefined;
          const result = await client.callTool({
            name: "submit-afs-query",
            arguments: {},
          });
          // Both submits must reach the facade with provenance, or a missing
          // catalog version would prove nothing.
          assert.notEqual(result.isError, true, `${submit} submit succeeded`);
          assert.equal(downstreamHeaders?.["User-Agent"], EXPECTED_USER_AGENT);
          assert.match(
            downstreamHeaders?.["X-Ab-AFS-Metadata"] ?? "",
            /playbook="/,
            `${submit} submit carries provenance metadata`,
          );
        }
      } finally {
        await client.close();
      }
      // Only the second submit can carry the version the first one observed.
      const metadata = downstreamHeaders?.["X-Ab-AFS-Metadata"] ?? "";
      assert.equal(metadata.includes('context="catalog-7"'), expected);
    });
  }

  for (const [era, body] of [
    ["2025-era", { method: "initialize", params: legacyInitializeParams() }],
    [
      "2026-07-28",
      { method: "tools/list", params: modernParams("2026-07-28") },
    ],
  ] as const) {
    test(`a failing server is logged as an error (${era})`, async () => {
      const errors = mock.method(log, "error", () => {});
      const warnings = mock.method(log, "warn", () => {});
      try {
        const url = await serve(async () => {
          throw new Error("specs failed to load");
        });
        const response = await post(url, body);
        assert.equal(response.status, 500);
        const reply = (await response.json()) as {
          id: unknown;
          error: { message: string };
        };
        assert.equal(reply.error.message, "Internal server error");
        assert.equal(reply.id, 1, "echoes the request's id");
        const logged = errors.mock.calls.map(
          (call) => call.arguments[0] as { error?: string; stack?: string },
        );
        assert.ok(
          logged.some(
            (entry) =>
              entry.error === "specs failed to load" && Boolean(entry.stack),
          ),
          "logged at error level, with the stack",
        );
        assert.equal(warnings.mock.callCount(), 0);
      } finally {
        errors.mock.restore();
        warnings.mock.restore();
      }
    });
  }

  test("an unsupported revision gets 400, no session and a warning", async () => {
    const errors = mock.method(log, "error", () => {});
    const warnings = mock.method(log, "warn", () => {});
    let factoryCalls = 0;
    try {
      const factory = afsQueryServer();
      const url = await serve(async (requestContext) => {
        factoryCalls += 1;
        return factory(requestContext);
      });
      const response = await post(url, {
        method: "tools/list",
        params: modernParams("2099-01-01"),
      });
      assert.equal(response.status, 400);
      const { error } = (await response.json()) as {
        error: { message: string };
      };
      assert.match(error.message, /2099-01-01/, "rejected for its revision");
      assert.equal(response.headers.get("mcp-session-id"), null);
      assert.equal(factoryCalls, 0);
      assert.equal(errors.mock.callCount(), 0);
      assert.equal(warnings.mock.callCount(), 1);
    } finally {
      errors.mock.restore();
      warnings.mock.restore();
    }
  });

  test("a header that contradicts the body gets 400 and a warning", async () => {
    const errors = mock.method(log, "error", () => {});
    const warnings = mock.method(log, "warn", () => {});
    try {
      const url = await serve(afsQueryServer());
      const response = await post(
        url,
        { method: "tools/list", params: modernParams("2026-07-28") },
        { "Mcp-Method": "tools/call" },
      );
      assert.equal(response.status, 400);
      assertLoggedAsClientMistake(
        errors,
        warnings,
        /^Rejected inbound request \([a-z0-9-]+\): /,
      );
    } finally {
      errors.mock.restore();
      warnings.mock.restore();
    }
  });

  test("a non-JSON body gets 415 and a warning", async () => {
    const errors = mock.method(log, "error", () => {});
    const warnings = mock.method(log, "warn", () => {});
    try {
      const url = await serve(afsQueryServer());
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Accept: "application/json, text/event-stream",
        },
        body: "not json",
      });
      assert.equal(response.status, 415);
      assertLoggedAsClientMistake(
        errors,
        warnings,
        /^Unsupported Media Type: Content-Type must be application\/json$/,
      );
    } finally {
      errors.mock.restore();
      warnings.mock.restore();
    }
  });
});

// A client mistake is logged once as a warning, with its stack, and never as
// an error. Pins the message texts `isClientMistake` matches, so an SDK
// release that rewords one fails here.
function assertLoggedAsClientMistake(
  errors: { mock: { callCount(): number } },
  warnings: { mock: { calls: { arguments: unknown[] }[] } },
  message: RegExp,
) {
  assert.equal(errors.mock.callCount(), 0, "nothing logged as an error");
  const entries = warnings.mock.calls.map(
    (call) => call.arguments[0] as { error?: string; stack?: string },
  );
  const matching = entries.filter((entry) => message.test(entry.error ?? ""));
  assert.equal(matching.length, 1, `one warning matching ${message}`);
  assert.ok(matching[0].stack, "the warning keeps the stack");
}

function legacyInitializeParams() {
  return {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "era-test-client", version: "9.8.7" },
  };
}

function modernParams(protocolVersion: string) {
  return {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": protocolVersion,
      "io.modelcontextprotocol/clientInfo": {
        name: "era-test-client",
        version: "9.8.7",
      },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  };
}

async function post(
  url: URL,
  body: { method: string; params: unknown },
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const protocolVersion = (body.params as { _meta?: Record<string, unknown> })
    ._meta?.["io.modelcontextprotocol/protocolVersion"];
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      // A 2026-07-28 request repeats its revision and method in headers.
      ...(typeof protocolVersion === "string"
        ? {
            "MCP-Protocol-Version": protocolVersion,
            "Mcp-Method": body.method,
          }
        : {}),
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });
}
