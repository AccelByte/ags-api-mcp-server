import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { Config } from "../../../../src/v2/config.js";
import createServer from "../../../../src/v2/mcp/server.js";

const TOKEN = "server-token-7f3a9c1e5b2d8f4a6c0e";
const CALLER_TOKEN = "caller-token-1b9d7e3f5a2c8e4b6d0f";
const ECHOED_TOKEN = "echoed-token-3c5e7a9b1d2f4e6a8c0b";
const SESSION_COOKIE = "session-cookie-9e8d7c6b5a4f3e2d1c0b";
const REDACTED = "***REDACTED***";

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

function assertAbsent(result: unknown, secret: string) {
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(secret), "result must not contain the secret");
  assert.ok(
    !serialized.includes(secret.slice(-12)),
    "result must not contain any part of the secret",
  );
}

function headerValue(headers: Record<string, unknown>, name: string) {
  const key = Object.keys(headers).find(
    (k) => k.toLowerCase() === name.toLowerCase(),
  );
  return key === undefined ? undefined : headers[key];
}

// A downstream that reflects credentials back, which run-apis must not relay.
function sensitiveResponseHeaders() {
  return new AxiosHeaders({
    Authorization: `Bearer ${ECHOED_TOKEN}`,
    "Set-Cookie": [`session=${SESSION_COOKIE}; HttpOnly`],
    "X-Trace-Id": "trace-1",
  });
}

type Mode = "ok" | "network-error" | "http-error";

type RunApisResult = {
  request: { headers: Record<string, unknown> };
  response?: { status?: number; headers?: Record<string, unknown> };
  error?: { code?: string; status?: number; headers?: Record<string, unknown> };
};

describe("run-apis credential redaction", () => {
  const originalAdapter = axios.defaults.adapter;
  let specsDir: string;
  let server: McpServer;
  let client: Client;
  let sent: InternalAxiosRequestConfig | undefined;
  let mode: Mode = "ok";

  before(async () => {
    specsDir = await mkdtemp(join(tmpdir(), "run-apis-redaction-"));
    await writeFile(join(specsDir, "demo.yaml"), spec);
    axios.defaults.adapter = async (config) => {
      sent = config;
      if (mode === "network-error") {
        throw new AxiosError("socket hang up", "ECONNRESET", config);
      }
      const response: AxiosResponse = {
        data: {},
        status: mode === "ok" ? 200 : 502,
        statusText: mode === "ok" ? "OK" : "Bad Gateway",
        headers: sensitiveResponseHeaders(),
        config,
      };
      if (mode === "http-error") {
        throw new AxiosError(
          "bad gateway",
          "ERR_BAD_RESPONSE",
          config,
          null,
          response,
        );
      }
      return response;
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
    mode = "ok";
  });

  async function callRunApis(headers?: Record<string, string>) {
    const result = await client.callTool({
      name: "run-apis",
      arguments: { spec: "demo", method: "GET", path: "/items", headers },
    });
    return { result, structured: result.structuredContent as RunApisResult };
  }

  test("masks credentials in a successful result but still sends the token", async () => {
    const { result, structured } = await callRunApis();

    assert.equal(sent?.headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(structured.response?.status, 200);
    assert.equal(structured.request.headers.Authorization, REDACTED);
    const responseHeaders = structured.response?.headers ?? {};
    assert.equal(headerValue(responseHeaders, "authorization"), REDACTED);
    assert.equal(headerValue(responseHeaders, "set-cookie"), REDACTED);
    assert.equal(headerValue(responseHeaders, "x-trace-id"), "trace-1");
    for (const secret of [TOKEN, ECHOED_TOKEN, SESSION_COOKIE]) {
      assertAbsent(result, secret);
    }
  });

  test("masks credentials in an HTTP-error result", async () => {
    mode = "http-error";
    const { result, structured } = await callRunApis();

    assert.equal(structured.error?.status, 502);
    assert.equal(structured.request.headers.Authorization, REDACTED);
    const errorHeaders = structured.error?.headers ?? {};
    assert.equal(headerValue(errorHeaders, "authorization"), REDACTED);
    assert.equal(headerValue(errorHeaders, "set-cookie"), REDACTED);
    assert.equal(headerValue(errorHeaders, "x-trace-id"), "trace-1");
    for (const secret of [TOKEN, ECHOED_TOKEN, SESSION_COOKIE]) {
      assertAbsent(result, secret);
    }
  });

  test("masks the token in a network-error result", async () => {
    mode = "network-error";
    const { result, structured } = await callRunApis();

    assert.equal(sent?.headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(structured.error?.code, "ECONNRESET");
    assert.equal(structured.error?.headers, undefined);
    assert.equal(structured.request.headers.Authorization, REDACTED);
    assertAbsent(result, TOKEN);
  });

  for (const name of ["Authorization", "authorization", "AUTHORIZATION"]) {
    test(`masks a caller-supplied ${name} header`, async () => {
      const { result, structured } = await callRunApis({
        [name]: `Bearer ${CALLER_TOKEN}`,
      });

      assert.equal(
        sent?.headers.get("authorization"),
        `Bearer ${CALLER_TOKEN}`,
      );
      assert.equal(headerValue(structured.request.headers, name), REDACTED);
      assertAbsent(result, CALLER_TOKEN);
      assertAbsent(result, TOKEN);
    });
  }

  test("masks a caller-supplied Cookie header", async () => {
    const { result, structured } = await callRunApis({
      Cookie: `session=${SESSION_COOKIE}`,
    });

    assert.equal(sent?.headers.get("cookie"), `session=${SESSION_COOKIE}`);
    assert.equal(structured.request.headers.Cookie, REDACTED);
    assertAbsent(result, SESSION_COOKIE);
  });
});
