// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import traceToolCalls from "../../../src/v2/mcp/tool-tracing.js";

const exporter = new InMemorySpanExporter();
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
trace.setGlobalTracerProvider(provider);
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

const CALLER = {
  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  spanId: "bbbbbbbbbbbbbbbb",
};
const CALLER_TRACEPARENT = `00-${CALLER.traceId}-${CALLER.spanId}-01`;
const META_TRACEPARENT =
  "00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01";

// SimpleSpanProcessor hands spans to the exporter asynchronously.
async function toolSpans() {
  await provider.forceFlush();
  return exporter
    .getFinishedSpans()
    .filter((span) => span.name.startsWith("tools/call"));
}

describe("traceToolCalls", () => {
  let server: McpServer;
  let client: Client;
  let activeSpanInTool: string | undefined;

  before(async () => {
    server = new McpServer({ name: "test", version: "1" });
    server.registerTool("ok", { description: "ok" }, async () => {
      activeSpanInTool = trace.getActiveSpan()?.spanContext().spanId;
      return { content: [{ type: "text", text: "ok" }] };
    });
    server.registerTool("fails", { description: "fails" }, async () => ({
      content: [{ type: "text", text: "nope" }],
      isError: true,
    }));
    server.registerTool(
      "with-headers",
      {
        description: "takes headers like run-apis",
        inputSchema: { headers: z.record(z.string(), z.string()).optional() },
      },
      async () => ({ content: [{ type: "text", text: "ok" }] }),
    );
    traceToolCalls(server);

    client = new Client({ name: "test-client", version: "1" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  after(async () => {
    await client.close();
    await server.close();
  });

  beforeEach(() => {
    exporter.reset();
    activeSpanInTool = undefined;
  });

  test("opens one SERVER span per call, active inside the tool", async () => {
    await client.callTool({ name: "ok", arguments: {} });

    const spans = await toolSpans();
    assert.equal(spans.length, 1);
    const [span] = spans;
    assert.equal(span.name, "tools/call ok");
    assert.equal(span.kind, SpanKind.SERVER);
    assert.equal(span.attributes["gen_ai.tool.name"], "ok");
    assert.equal(span.attributes["mcp.method.name"], "tools/call");
    assert.equal(span.status.code, SpanStatusCode.UNSET);
    assert.equal(activeSpanInTool, span.spanContext().spanId);
  });

  test("marks a tool error result as an error", async () => {
    await client.callTool({ name: "fails", arguments: {} });

    const [span] = await toolSpans();
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes["error.type"], "tool_error");
  });

  test("does not put an unregistered tool name in the span name", async () => {
    // SDK v2 answers an unknown tool with a protocol error, not an isError result.
    await assert.rejects(
      client.callTool({ name: "made-up-name", arguments: {} }),
      /not found/,
    );

    const [span] = await toolSpans();
    assert.equal(span.name, "tools/call unknown");
    assert.equal(span.attributes["gen_ai.tool.name"], "unknown");
  });

  test("continues the trace in the run-apis headers argument", async () => {
    await client.callTool({
      name: "with-headers",
      arguments: { headers: { Traceparent: CALLER_TRACEPARENT } },
      _meta: { traceparent: META_TRACEPARENT },
    });

    const [span] = await toolSpans();
    assert.equal(span.spanContext().traceId, CALLER.traceId);
    assert.equal(span.parentSpanContext?.spanId, CALLER.spanId);
  });

  test("falls back to the trace context in _meta", async () => {
    await client.callTool({
      name: "ok",
      arguments: {},
      _meta: { traceparent: META_TRACEPARENT },
    });

    const [span] = await toolSpans();
    assert.equal(span.parentSpanContext?.spanId, "dddddddddddddddd");
  });

  test("ignores a malformed traceparent", async () => {
    await client.callTool({
      name: "with-headers",
      arguments: { headers: { traceparent: "not-a-traceparent" } },
    });

    const [span] = await toolSpans();
    assert.equal(span.parentSpanContext, undefined);
  });
});
