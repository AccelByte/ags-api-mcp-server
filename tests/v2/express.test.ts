// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Server } from "node:http";

import { create } from "../../src/v2/express.js";
import log from "../../src/v2/logger.js";

async function listen(): Promise<{ server: Server; port: number }> {
  const app = create();
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = server.address() as { port: number };
  return { server, port };
}

test("exposes Mcp-Session-Id to cross-origin callers for the AFT-215 bridge", async () => {
  // The session bridge is only usable by a browser client if it can read the
  // minted id off the response, which same-origin policy hides unless the
  // header is explicitly exposed. This asserts the exposure so that removing
  // the bridge without reverting `cors({})` in src/v2/express.ts fails a test
  // rather than leaving a stale entry for a header the server no longer sends.
  const { server, port } = await listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: "https://example.invalid" },
    });
    assert.match(
      response.headers.get("access-control-expose-headers") ?? "",
      /Mcp-Session-Id/i,
    );
  } finally {
    server.close();
  }
});

// The line is written on `close`, which can land just after the client has
// read the response.
async function completedLines(
  info: { mock: { calls: { arguments: unknown[] }[] } },
  count: number,
): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const done = info.mock.calls.filter(
      (call) => call.arguments[1] === "Request completed",
    ).length;
    if (done >= count) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  assert.fail(`expected ${count} Request completed lines`);
}

test("adds the MCP usage record to the Request completed line, and only where set", async () => {
  const info = mock.method(log, "info", () => {});
  const app = create();
  app.get("/with-usage", (_req, res) => {
    res.locals.mcpUsage = { rpcMethod: "tools/call", toolName: "search-apis" };
    res.json({});
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = server.address() as { port: number };
  try {
    await (await fetch(`http://127.0.0.1:${port}/with-usage`)).arrayBuffer();
    await (await fetch(`http://127.0.0.1:${port}/health`)).arrayBuffer();
    await completedLines(info, 2);
    const lines = info.mock.calls
      .filter((call) => call.arguments[1] === "Request completed")
      .map(
        (call) =>
          call.arguments[0] as {
            url: string;
            statusCode: number;
            aborted?: boolean;
            mcp?: unknown;
          },
      );
    assert.deepEqual(lines.find((line) => line.url === "/with-usage")?.mcp, {
      rpcMethod: "tools/call",
      toolName: "search-apis",
    });
    assert.equal(lines.find((line) => line.url === "/health")?.mcp, undefined);
    // A response sent in full keeps its status and isn't marked aborted.
    const sent = lines.find((line) => line.url === "/with-usage");
    assert.equal(sent?.statusCode, 200);
    assert.equal(sent?.aborted, undefined);
  } finally {
    info.mock.restore();
    server.close();
  }
});

test("logs a request whose client disconnected, with what it recorded so far", async () => {
  const info = mock.method(log, "info", () => {});
  const app = create();
  let reached: () => void = () => {};
  const handlerReached = new Promise<void>((resolve) => {
    reached = resolve;
  });
  app.get("/slow", (_req, res) => {
    res.locals.mcpUsage = { rpcMethod: "tools/call", toolName: "run-apis" };
    reached();
    // Never answers: the client gives up first.
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = server.address() as { port: number };
  try {
    const controller = new AbortController();
    const request = fetch(`http://127.0.0.1:${port}/slow`, {
      signal: controller.signal,
    }).catch(() => undefined);
    await handlerReached;
    controller.abort();
    await request;
    await completedLines(info, 1);
    const line = info.mock.calls.find(
      (call) => call.arguments[1] === "Request completed",
    )?.arguments[0] as { statusCode: number; aborted?: boolean; mcp?: unknown };
    assert.equal(line.statusCode, 499);
    assert.equal(line.aborted, true);
    assert.deepEqual(line.mcp, {
      rpcMethod: "tools/call",
      toolName: "run-apis",
    });
  } finally {
    info.mock.restore();
    server.closeAllConnections();
    server.close();
  }
});
