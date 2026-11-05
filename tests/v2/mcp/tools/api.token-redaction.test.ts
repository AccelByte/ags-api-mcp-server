import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { Config } from "../../../../src/v2/config.js";
import createServer from "../../../../src/v2/mcp/server.js";

const TOKEN = "server-token-7f3a9c1e5b2d8f4a6c0e";
const CALLER_TOKEN = "caller-token-1b9d7e3f5a2c8e4b6d0f";

const spec = `openapi: 3.0.0
info: { title: Demo, version: 1.0.0 }
servers: [{ url: https://ags.invalid }]
paths:
  /items:
    get:
      responses: { '200': { description: OK } }
`;

function testConfig(specsDir: string): Config {
  return {
    mcp: {
      port: 3000,
      path: "/mcp",
      serverUrl: "http://localhost:3000",
      enableAuth: false,
      enableRenderTools: false,
      allowDirectPins: false,
      authServerDiscoveryMode: "none",
    },
    openapi: {
      specsDir,
      searchLimit: 10,
      maxSearchLimit: 50,
      runTimeoutMs: 15_000,
      maxRunTimeoutMs: 60_000,
      serverUrl: "https://ags.invalid",
      includeWriteRequests: false,
    },
    runtime: { nodeEnv: "development", logLevel: "error" },
    hosted: {
      enabled: false,
      validateTokenIssuer: true,
      allowParentDomainIssuer: false,
    },
  };
}

function assertNoToken(result: unknown, token: string) {
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(token), "result must not contain the token");
  assert.ok(
    !serialized.includes(token.slice(-12)),
    "result must not contain any part of the token",
  );
}

describe("run-apis token redaction", () => {
  const originalAdapter = axios.defaults.adapter;
  let specsDir: string;
  let server: McpServer;
  let client: Client;
  let sent: InternalAxiosRequestConfig | undefined;
  let failWithNetworkError = false;

  before(async () => {
    specsDir = await mkdtemp(join(tmpdir(), "run-apis-redaction-"));
    await writeFile(join(specsDir, "demo.yaml"), spec);
    axios.defaults.adapter = async (config) => {
      sent = config;
      if (failWithNetworkError) {
        throw new AxiosError("socket hang up", "ECONNRESET", config);
      }
      return { data: {}, status: 200, statusText: "OK", headers: {}, config };
    };
    server = await createServer("test", "1", testConfig(specsDir));
    client = new Client({ name: "test-client", version: "1" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    // Stands in for the auth middleware, which hands the server the bearer token.
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (message, options) =>
      send(message, {
        ...options,
        authInfo: { token: TOKEN, clientId: "test-client", scopes: [] },
      });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  after(async () => {
    axios.defaults.adapter = originalAdapter;
    await client.close();
    await server.close();
    await rm(specsDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    sent = undefined;
    failWithNetworkError = false;
  });

  test("masks the token in a successful result but still sends it", async () => {
    const result = await client.callTool({
      name: "run-apis",
      arguments: { spec: "demo", method: "GET", path: "/items" },
    });

    assert.equal(sent?.headers.Authorization, `Bearer ${TOKEN}`);
    const structured = result.structuredContent as {
      request: { headers: Record<string, string> };
      response?: { status?: number };
    };
    assert.equal(structured.response?.status, 200);
    assert.equal(structured.request.headers.Authorization, "***REDACTED***");
    assertNoToken(result, TOKEN);
  });

  test("masks the token in a network-error result", async () => {
    failWithNetworkError = true;
    const result = await client.callTool({
      name: "run-apis",
      arguments: { spec: "demo", method: "GET", path: "/items" },
    });

    assert.equal(sent?.headers.Authorization, `Bearer ${TOKEN}`);
    const structured = result.structuredContent as {
      request: { headers: Record<string, string> };
      error?: { code?: string };
    };
    assert.equal(structured.error?.code, "ECONNRESET");
    assert.equal(structured.request.headers.Authorization, "***REDACTED***");
    assertNoToken(result, TOKEN);
  });

  test("masks a caller-supplied Authorization header", async () => {
    const result = await client.callTool({
      name: "run-apis",
      arguments: {
        spec: "demo",
        method: "GET",
        path: "/items",
        headers: { Authorization: `Bearer ${CALLER_TOKEN}` },
      },
    });

    assert.equal(sent?.headers.Authorization, `Bearer ${CALLER_TOKEN}`);
    const structured = result.structuredContent as {
      request: { headers: Record<string, string> };
    };
    assert.equal(structured.request.headers.Authorization, "***REDACTED***");
    assertNoToken(result, CALLER_TOKEN);
    assertNoToken(result, TOKEN);
  });
});
