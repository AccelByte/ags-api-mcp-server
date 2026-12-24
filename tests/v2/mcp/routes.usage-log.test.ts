// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import axios from "axios";
import express from "express";

import type { Config } from "../../../src/v2/config.js";
import registerMcpRoutes from "../../../src/v2/mcp/routes.js";
import createServer from "../../../src/v2/mcp/server.js";
import { clearSessions } from "../../../src/v2/mcp/session-cache.js";
import type { UsageRecord } from "../../../src/v2/mcp/usage-log.js";
import { version } from "../../../src/v2/version.js";

// A literal address, so the SSRF guard needs no DNS. Nothing is sent.
const AGS_URL = "https://203.0.113.1";

const spec = `openapi: 3.0.0
info: { title: Demo, version: 1.0.0 }
servers: [{ url: ${AGS_URL} }]
paths:
  /items:
    get:
      responses: { '200': { description: OK } }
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
      serverUrl: AGS_URL,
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

let specsDir: string;
let httpServer: http.Server | undefined;
// What each finished response carried for the "Request completed" line.
let completed: (UsageRecord | undefined)[];

beforeEach(async () => {
  clearSessions();
  completed = [];
  specsDir = await mkdtemp(join(tmpdir(), "routes-usage-"));
  await writeFile(join(specsDir, "demo.yaml"), spec);
});

afterEach(async () => {
  const listening = httpServer;
  httpServer = undefined;
  if (listening) {
    await new Promise<void>((resolve) => listening.close(() => resolve()));
  }
  await rm(specsDir, { recursive: true, force: true });
});

async function serve({
  enableAuth = false,
  includeWriteRequests = false,
} = {}): Promise<URL> {
  const config = testConfig(specsDir);
  config.openapi.includeWriteRequests = includeWriteRequests;
  const app = express();
  app.use(express.json());
  // Read at the same point express.ts reads it: when the response closes.
  app.use((_req, res, next) => {
    res.on("close", () => completed.push(res.locals.mcpUsage));
    next();
  });
  registerMcpRoutes(app, (ctx) => createServer("test", "1", config, ctx), {
    enableAuth,
  });
  httpServer = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = httpServer.address() as { port: number };
  return new URL(`http://127.0.0.1:${port}/mcp`);
}

async function searchOnce(
  url: URL,
  mode: "legacy" | { pin: string },
): Promise<UsageRecord> {
  const client = new Client(
    { name: "usage-test-client", version: "4.5.6" },
    { versionNegotiation: { mode } },
  );
  await client.connect(new StreamableHTTPClientTransport(url));
  try {
    await client.callTool({
      name: "search-apis",
      arguments: { query: "items" },
    });
  } finally {
    await client.close();
  }
  const call = completed.find((record) => record?.rpcMethod === "tools/call");
  assert.ok(call, "the tools/call response carries a usage record");
  return call;
}

describe("MCP usage record on the route", () => {
  test("a 2026-07-28 client's tool call carries its revision, identity and tool", async () => {
    const record = await searchOnce(await serve(), { pin: "2026-07-28" });
    assert.equal(record.serverVersion, version);
    assert.equal(record.protocolVersion, "2026-07-28");
    assert.equal(record.clientName, "usage-test-client");
    assert.equal(record.clientVersion, "4.5.6");
    assert.equal(record.toolName, "search-apis");
    assert.equal(record.toolOutcome, "ok");
    assert.equal(record.search?.query, "items");
  });

  test("a 2025-era client's tool call carries the header revision and its initialize identity", async () => {
    const record = await searchOnce(await serve(), "legacy");
    assert.match(record.protocolVersion ?? "", /^2025-/);
    assert.equal(record.clientName, "usage-test-client");
    assert.equal(record.toolName, "search-apis");
  });

  const promptAnswers = [
    { action: "accept", approval: "allowed", status: 200 },
    { action: "decline", approval: "refused", status: undefined },
  ] as const;
  for (const { action, approval, status } of promptAnswers) {
    test(`a write the user answers with ${action} on a 2026-07-28 client logs an asked call, then ${approval} from the prompt`, async () => {
      const originalAdapter = axios.defaults.adapter;
      axios.defaults.adapter = async (config) => ({
        data: {},
        status: 200,
        statusText: "OK",
        headers: {},
        config,
      });
      try {
        const url = await serve({ includeWriteRequests: true });
        const client = new Client(
          { name: "usage-test-client", version: "4.5.6" },
          {
            capabilities: { elicitation: { form: {} } },
            versionNegotiation: { mode: { pin: "2026-07-28" } },
          },
        );
        client.setRequestHandler("elicitation/create", async () => ({
          action,
        }));
        await client.connect(new StreamableHTTPClientTransport(url));
        try {
          await client.callTool({
            name: "run-apis",
            arguments: { apiId: "demo:POST:/items" },
          });
        } finally {
          await client.close();
        }
        const runs = completed.filter((r) => r?.toolName === "run-apis");
        assert.deepEqual(
          runs.map((r) => [r?.run?.approval, r?.run?.approvalSource]),
          [
            ["asked", undefined],
            [approval, "prompt"],
          ],
        );
        assert.equal(runs[1]?.run?.status, status);
      } finally {
        axios.defaults.adapter = originalAdapter;
      }
    });
  }

  test("a request refused for missing auth carries no usage record", async () => {
    const url = await serve({ enableAuth: true });
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401);
    await response.arrayBuffer();
    assert.deepEqual(completed, [undefined]);
  });
});
