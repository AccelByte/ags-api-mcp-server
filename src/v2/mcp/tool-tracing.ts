// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  type Context,
  context,
  isSpanContextValid,
  type Link,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import type { McpServer } from "@modelcontextprotocol/server";

import log from "../logger.js";
import { name, version } from "../version.js";
import { recordUsage } from "./usage-log.js";

type CallToolHandler = (request: unknown, ctx: unknown) => Promise<unknown>;

type CallToolRequest = {
  id?: string | number;
  params?: { name?: unknown; arguments?: unknown; _meta?: unknown };
};

type Carrier = Record<string, string>;

function traceCarrier(source: unknown): Carrier | undefined {
  if (!source || typeof source !== "object") return undefined;
  const carrier: Carrier = Object.fromEntries(
    Object.entries(source)
      .map(([key, value]) => [key.toLowerCase(), value] as const)
      .filter(
        (entry): entry is readonly [string, string] =>
          (entry[0] === "traceparent" || entry[0] === "tracestate") &&
          typeof entry[1] === "string",
      ),
  );
  return carrier.traceparent ? carrier : undefined;
}

function extractValid(carrier: Carrier | undefined): Context | undefined {
  if (!carrier) return undefined;
  const extracted = propagation.extract(ROOT_CONTEXT, carrier);
  const spanContext = trace.getSpanContext(extracted);
  return spanContext && isSpanContextValid(spanContext) ? extracted : undefined;
}

/**
 * The caller's trace context for this call, most specific first:
 * 1. `run-apis` `headers` argument, where AGS Assistant puts it; its MCP
 *    client sends no trace headers on the HTTP request itself.
 * 2. The request's `_meta`, for clients that carry it in the MCP message.
 * 3. Otherwise the active context, continued from the HTTP headers.
 */
function callerContext(params: CallToolRequest["params"]): Context | undefined {
  const args = params?.arguments as { headers?: unknown } | undefined;
  return (
    extractValid(traceCarrier(args?.headers)) ??
    // eslint-disable-next-line no-underscore-dangle
    extractValid(traceCarrier(params?._meta))
  );
}

const tracer = trace.getTracer(name, version);

const CALL_TOOL = "tools/call";

/**
 * Wraps the SDK's `tools/call` handler in one span per call, named after the
 * MCP semantic conventions. Must run after every tool is registered: the SDK
 * installs the handler on the first registration.
 */
let warnedNoCallTool = false;

export default function traceToolCalls(server: McpServer): void {
  // eslint-disable-next-line no-underscore-dangle
  const internals = server as unknown as {
    _registeredTools: Record<string, unknown>;
    server: { _requestHandlers: Map<string, CallToolHandler> };
  };
  // eslint-disable-next-line no-underscore-dangle
  const handlers = internals.server._requestHandlers;
  const callTool = handlers?.get(CALL_TOOL);
  if (!callTool) {
    // A server is built per request: warn once, not on every POST.
    if (!warnedNoCallTool) {
      warnedNoCallTool = true;
      log.warn(
        { method: CALL_TOOL },
        "SDK tools/call handler not found; tool calls are not traced, and the usage log has no tool name or outcome",
      );
    }
    return;
  }
  // eslint-disable-next-line no-underscore-dangle
  const registered = internals._registeredTools;

  handlers.set(CALL_TOOL, (request, ctx) => {
    const { id, params } = (request ?? {}) as CallToolRequest;
    // Callers choose the name; an unregistered one must not mint a new span name.
    const toolName =
      typeof params?.name === "string" && Object.hasOwn(registered, params.name)
        ? params.name
        : "unknown";

    const active = context.active();
    const parent = callerContext(params);
    const httpSpan = trace.getSpanContext(active);
    // Re-parented away from the HTTP request span: keep a link back to it.
    const links: Link[] =
      parent && httpSpan && isSpanContextValid(httpSpan)
        ? [{ context: httpSpan }]
        : [];

    return tracer.startActiveSpan(
      `${CALL_TOOL} ${toolName}`,
      {
        kind: SpanKind.SERVER,
        links,
        attributes: {
          "mcp.method.name": CALL_TOOL,
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": toolName,
          ...(id !== undefined && { "jsonrpc.request.id": String(id) }),
        },
      },
      parent ?? active,
      async (span) => {
        // Installed on every server, traced or not, so this is also where the
        // usage log learns which tool ran and how it ended.
        recordUsage({ toolName });
        try {
          const result = await callTool(request, ctx);
          if ((result as { isError?: unknown } | undefined)?.isError === true) {
            span.setAttribute("error.type", "tool_error");
            span.setStatus({ code: SpanStatusCode.ERROR });
            recordUsage({ toolOutcome: "tool_error" });
          } else {
            recordUsage({ toolOutcome: "ok" });
          }
          return result;
        } catch (error) {
          // The name only: messages can quote request headers or bodies.
          const type = error instanceof Error ? error.name : "unknown";
          span.setAttribute("error.type", type);
          span.setStatus({ code: SpanStatusCode.ERROR, message: type });
          recordUsage({ toolOutcome: "protocol_error" });
          throw error;
        } finally {
          span.end();
        }
      },
    );
  });
}
