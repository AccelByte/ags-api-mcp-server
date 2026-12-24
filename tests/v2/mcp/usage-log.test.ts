// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios, { AxiosError } from "axios";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

import type { Config } from "../../../src/v2/config.js";
import createServer from "../../../src/v2/mcp/server.js";
import traceToolCalls from "../../../src/v2/mcp/tool-tracing.js";
import {
  createUsageRecord,
  MAX_LOGGED_STRING,
  recordUsage,
  requestUsageFields,
  runWithUsageRecord,
  type UsageRecord,
} from "../../../src/v2/mcp/usage-log.js";

const UI_CAPABILITIES = {
  extensions: {
    "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
  },
};

describe("requestUsageFields", () => {
  test("reads a 2026-07-28 request's revision and capabilities from _meta", () => {
    const fields = requestUsageFields(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search-apis",
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": UI_CAPABILITIES,
          },
        },
      },
      {},
    );
    assert.deepEqual(fields, {
      rpcMethod: "tools/call",
      protocolVersion: "2026-07-28",
      supportsUi: true,
    });
  });

  test("reads a 2025-era initialize's revision and capabilities from params", () => {
    const fields = requestUsageFields(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {} },
      },
      {},
    );
    assert.deepEqual(fields, {
      rpcMethod: "initialize",
      protocolVersion: "2025-06-18",
      supportsUi: false,
    });
  });

  test("reads a later 2025-era request's revision from the header", () => {
    const fields = requestUsageFields(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "mcp-protocol-version": "2025-11-25" },
    );
    assert.deepEqual(fields, {
      rpcMethod: "tools/list",
      protocolVersion: "2025-11-25",
      supportsUi: undefined,
    });
  });

  test("ignores capabilities on a 2025-era request other than initialize", () => {
    const fields = requestUsageFields(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: { capabilities: UI_CAPABILITIES },
      },
      {},
    );
    assert.equal(fields.supportsUi, undefined);
  });

  test("leaves the revision unset when the client sends none", () => {
    const fields = requestUsageFields(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {},
    );
    assert.equal(fields.protocolVersion, undefined);
  });

  test("names the prompt or resource a request asks for", () => {
    assert.equal(
      requestUsageFields(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "prompts/get",
          params: { name: "p1" },
        },
        {},
      ).promptName,
      "p1",
    );
    assert.equal(
      requestUsageFields(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: { uri: "ui://chart" },
        },
        {},
      ).resourceUri,
      "ui://chart",
    );
    const call = requestUsageFields(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t" } },
      {},
    );
    assert.equal(call.promptName, undefined);
    assert.equal(call.resourceUri, undefined);
  });

  test("labels a JSON-RPC batch", () => {
    assert.deepEqual(requestUsageFields([{ method: "ping" }], {}), {
      rpcMethod: "batch",
    });
  });

  test("returns nothing for a body that is not JSON-RPC", () => {
    assert.deepEqual(requestUsageFields(undefined, {}), {});
  });
});

describe("recordUsage", () => {
  test("adds to the current request's record", () => {
    const record: UsageRecord = { rpcMethod: "tools/call" };
    runWithUsageRecord(record, () => recordUsage({ toolName: "x" }));
    assert.deepEqual(record, { rpcMethod: "tools/call", toolName: "x" });
  });

  test("does nothing outside a request", () => {
    assert.doesNotThrow(() => recordUsage({ toolName: "x" }));
  });

  test("records nothing more on a batch, whose tool calls would overwrite each other", () => {
    const record: UsageRecord = { rpcMethod: "batch" };
    runWithUsageRecord(record, () =>
      recordUsage({ toolName: "x", toolOutcome: "ok" }),
    );
    assert.deepEqual(record, { rpcMethod: "batch" });
  });

  test("cuts an oversized string and notes its original length", () => {
    const long = "q".repeat(MAX_LOGGED_STRING + 500);
    const record: UsageRecord = {};
    runWithUsageRecord(record, () =>
      recordUsage({ search: { query: long, limit: 3 } }),
    );
    assert.equal(record.search?.query, long.slice(0, MAX_LOGGED_STRING));
    assert.equal(record.search?.limit, 3);
    assert.deepEqual(record.truncated, {
      "search.query": MAX_LOGGED_STRING + 500,
    });
  });

  test("leaves a string at the limit whole, with no truncated field", () => {
    const exact = "q".repeat(MAX_LOGGED_STRING);
    const record: UsageRecord = {};
    runWithUsageRecord(record, () => recordUsage({ search: { query: exact } }));
    assert.equal(record.search?.query, exact);
    assert.equal(record.truncated, undefined);
  });

  test("keeps the original length when an already-cut value is recorded again", () => {
    const long = "p".repeat(MAX_LOGGED_STRING * 3);
    const record: UsageRecord = {};
    runWithUsageRecord(record, () => {
      recordUsage({ run: { operationFound: true, operationId: long } });
      recordUsage({
        run: { operationFound: true, ...record.run, status: 200 },
      });
    });
    assert.equal(record.run?.status, 200);
    assert.deepEqual(record.truncated, {
      "run.operationId": MAX_LOGGED_STRING * 3,
    });
  });
});

describe("createUsageRecord", () => {
  test("caps the request-level fields too", () => {
    const record = createUsageRecord({
      clientName: "c".repeat(MAX_LOGGED_STRING + 1),
      rpcMethod: "tools/call",
    });
    assert.equal(record.clientName?.length, MAX_LOGGED_STRING);
    assert.equal(record.rpcMethod, "tools/call");
    assert.deepEqual(record.truncated, { clientName: MAX_LOGGED_STRING + 1 });
  });
});

async function connected(server: McpServer): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
}

async function recordFor(call: () => Promise<unknown>): Promise<UsageRecord> {
  const record: UsageRecord = {};
  await runWithUsageRecord(record, async () => {
    await call().catch(() => undefined);
  });
  return record;
}

describe("tools/call wrapper", () => {
  let server: McpServer;
  let client: Client;

  before(async () => {
    server = new McpServer({ name: "test", version: "1" });
    server.registerTool("ok", { description: "ok" }, async () => ({
      content: [{ type: "text", text: "ok" }],
    }));
    server.registerTool("fails", { description: "fails" }, async () => ({
      content: [{ type: "text", text: "nope" }],
      isError: true,
    }));
    traceToolCalls(server);
    client = await connected(server);
  });

  after(async () => {
    await client.close();
    await server.close();
  });

  test("records the tool and a successful outcome", async () => {
    const record = await recordFor(() =>
      client.callTool({ name: "ok", arguments: {} }),
    );
    assert.equal(record.toolName, "ok");
    assert.equal(record.toolOutcome, "ok");
  });

  test("records a tool that reports an error", async () => {
    const record = await recordFor(() =>
      client.callTool({ name: "fails", arguments: {} }),
    );
    assert.equal(record.toolName, "fails");
    assert.equal(record.toolOutcome, "tool_error");
  });

  test("records an unregistered tool as unknown with a protocol error", async () => {
    // The SDK answers an unknown tool by throwing a protocol error, never by
    // calling a handler: the wrapper's catch path.
    const record = await recordFor(() =>
      client.callTool({ name: "made-up-tool", arguments: {} }),
    );
    assert.equal(record.toolName, "unknown");
    assert.equal(record.toolOutcome, "protocol_error");
  });
});

const spec = `openapi: 3.0.0
info: { title: Demo, version: 1.0.0 }
servers: [{ url: https://ags.invalid }]
paths:
  /users/{userId}/items:
    get:
      parameters:
        - { name: userId, in: path, required: true, schema: { type: string } }
      responses: { '200': { description: OK } }
  /items:
    post:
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

describe("core tools", () => {
  const originalAdapter = axios.defaults.adapter;
  const SECRET = "player-secret-123";
  const OPERATION = "demo:GET:/users/{userId}/items";
  let specsDir: string;
  let server: McpServer;
  let client: Client;
  // When set, the next downstream call fails with this HTTP status.
  let failWith: number | undefined;
  // When set, the next downstream call times out with no response.
  let timeOut = false;
  // Write operations load, so the approval step runs.
  let writeServer: McpServer;
  let writeClient: Client;

  before(async () => {
    specsDir = await mkdtemp(join(tmpdir(), "usage-log-"));
    await writeFile(join(specsDir, "demo.yaml"), spec);
    axios.defaults.adapter = async (config) => {
      if (timeOut) {
        timeOut = false;
        throw new AxiosError("timeout exceeded", "ECONNABORTED", config);
      }
      const response = {
        data: { secret: SECRET },
        status: failWith ?? 200,
        statusText: failWith ? "Error" : "OK",
        headers: {},
        config,
      };
      if (failWith) {
        failWith = undefined;
        throw new AxiosError(
          "Request failed",
          "ERR_BAD_REQUEST",
          config,
          null,
          response,
        );
      }
      return response;
    };
    server = await createServer("test", "1", testConfig(specsDir));
    client = await connected(server);
    const writeConfig = testConfig(specsDir);
    writeConfig.openapi.includeWriteRequests = true;
    writeServer = await createServer("test", "1", writeConfig);
    writeClient = await connected(writeServer);
  });

  after(async () => {
    axios.defaults.adapter = originalAdapter;
    await client.close();
    await server.close();
    await writeClient.close();
    await writeServer.close();
    await rm(specsDir, { recursive: true, force: true });
  });

  test("search-apis records its inputs", async () => {
    const record = await recordFor(() =>
      client.callTool({
        name: "search-apis",
        arguments: { query: "User Items", limit: 3, method: "GET" },
      }),
    );
    assert.equal(record.toolName, "search-apis");
    assert.deepEqual(record.search, {
      query: "User Items",
      limit: 3,
      method: "GET",
      tag: undefined,
      spec: undefined,
    });
  });

  test("describe-apis records the resolved operation id only", async () => {
    const record = await recordFor(() =>
      client.callTool({
        name: "describe-apis",
        arguments: { apiId: OPERATION },
      }),
    );
    assert.deepEqual(record.describe, {
      operationFound: true,
      operationId: OPERATION,
    });
  });

  test("run-apis records the operation template, status and duration, and no parameter values", async () => {
    const record = await recordFor(() =>
      client.callTool({
        name: "run-apis",
        arguments: {
          apiId: OPERATION,
          pathParams: { userId: SECRET },
          query: { filter: SECRET },
          headers: { "x-extra": SECRET },
        },
      }),
    );
    assert.equal(record.run?.operationFound, true);
    assert.equal(record.run?.operationId, OPERATION);
    assert.equal(record.run?.status, 200);
    assert.equal(typeof record.run?.durationMs, "number");
    assert.ok(
      !JSON.stringify(record).includes(SECRET),
      "the usage record must not carry parameter values, headers or response data",
    );
  });

  test("run-apis logs only operationFound: false for an operation it cannot resolve", async () => {
    const record = await recordFor(() =>
      client.callTool({
        name: "run-apis",
        arguments: {
          spec: "demo",
          method: "GET",
          path: "/users/PLAYER-ID-123/items?email=jo@x.com",
          pathParams: { userId: SECRET },
          query: { filter: SECRET },
        },
      }),
    );
    assert.deepEqual(record.run, {
      operationFound: false,
      operationId: undefined,
    });
    const logged = JSON.stringify(record);
    for (const value of ["PLAYER-ID-123", "jo@x.com", SECRET]) {
      assert.ok(!logged.includes(value), `${value} must stay out of the log`);
    }
  });

  test("run-apis records an upstream failure's status and duration, and not its body", async () => {
    failWith = 404;
    const record = await recordFor(() =>
      client.callTool({
        name: "run-apis",
        arguments: { apiId: OPERATION, pathParams: { userId: "u1" } },
      }),
    );
    assert.equal(record.run?.operationId, OPERATION);
    assert.equal(record.run?.status, 404);
    assert.equal(record.run?.errorCode, undefined);
    // The tool reported AGS's answer successfully; the failure is in status.
    assert.equal(record.toolOutcome, "ok");
    assert.equal(typeof record.run?.durationMs, "number");
    assert.ok(!JSON.stringify(record).includes(SECRET));
  });

  test("run-apis records the error code when AGS sends no response", async () => {
    timeOut = true;
    const record = await recordFor(() =>
      client.callTool({
        name: "run-apis",
        arguments: { apiId: OPERATION, pathParams: { userId: "u1" } },
      }),
    );
    assert.equal(record.run?.status, undefined);
    assert.equal(record.run?.errorCode, "ECONNABORTED");
    assert.equal(record.toolOutcome, "ok");
  });

  test("run-apis records an allowed and a refused write", async () => {
    const write = (allow: boolean) =>
      recordFor(() =>
        writeClient.callTool({
          name: "run-apis",
          arguments: { apiId: "demo:POST:/items", allow },
        }),
      );
    const allowed = await write(true);
    assert.equal(allowed.run?.approval, "allowed");
    assert.equal(allowed.run?.approvalSource, "argument");
    assert.equal(allowed.run?.status, 200);
    const refused = await write(false);
    assert.equal(refused.run?.approval, "refused");
    assert.equal(refused.run?.approvalSource, "argument");
    assert.equal(refused.run?.status, undefined);
  });

  test("run-apis records a write it could not ask about", async () => {
    // The test client declares no elicitation capability and passes no allow.
    const record = await recordFor(() =>
      writeClient.callTool({
        name: "run-apis",
        arguments: { apiId: "demo:POST:/items" },
      }),
    );
    assert.equal(record.run?.approval, "unsupported");
    assert.equal(record.run?.approvalSource, undefined);
    assert.equal(record.run?.status, undefined);
  });

  test("run-apis refused in read-only mode records no operation and no status", async () => {
    // Read-only mode loads no write operations, so the apiId cannot resolve;
    // the refusal still happens, and no downstream call is made.
    const record = await recordFor(() =>
      client.callTool({
        name: "run-apis",
        arguments: { apiId: "demo:POST:/items" },
      }),
    );
    assert.equal(record.toolName, "run-apis");
    assert.equal(record.run?.operationFound, false);
    assert.equal(record.run?.status, undefined);
  });
});
