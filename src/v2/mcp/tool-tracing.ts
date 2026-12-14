// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { name, version } from "../version.js";

type CallToolHandler = (request: unknown, extra: unknown) => Promise<unknown>;

type CallToolRequest = {
  id?: string | number;
  params?: { name?: unknown };
};

const tracer = trace.getTracer(name, version);

const CALL_TOOL = CallToolRequestSchema.shape.method.value;

/**
 * Wraps the SDK's `tools/call` handler in one span per call, named after the
 * MCP semantic conventions. Must run after every tool is registered: the SDK
 * installs the handler on the first registration.
 */
export default function traceToolCalls(server: McpServer): void {
  // eslint-disable-next-line no-underscore-dangle
  const internals = server as unknown as {
    _registeredTools: Record<string, unknown>;
    server: { _requestHandlers: Map<string, CallToolHandler> };
  };
  // eslint-disable-next-line no-underscore-dangle
  const handlers = internals.server._requestHandlers;
  const callTool = handlers.get(CALL_TOOL);
  if (!callTool) return;
  // eslint-disable-next-line no-underscore-dangle
  const registered = internals._registeredTools;

  handlers.set(CALL_TOOL, (request, extra) => {
    const { id, params } = (request ?? {}) as CallToolRequest;
    // Callers choose the name; an unregistered one must not mint a new span name.
    const toolName =
      typeof params?.name === "string" && Object.hasOwn(registered, params.name)
        ? params.name
        : "unknown";

    return tracer.startActiveSpan(
      `${CALL_TOOL} ${toolName}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          "mcp.method.name": CALL_TOOL,
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": toolName,
          ...(id !== undefined && { "jsonrpc.request.id": String(id) }),
        },
      },
      async (span) => {
        try {
          const result = await callTool(request, extra);
          if ((result as { isError?: unknown } | undefined)?.isError === true) {
            span.setAttribute("error.type", "tool_error");
            span.setStatus({ code: SpanStatusCode.ERROR });
          }
          return result;
        } catch (error) {
          // The name only: messages can quote request headers or bodies.
          const type = error instanceof Error ? error.name : "unknown";
          span.setAttribute("error.type", type);
          span.setStatus({ code: SpanStatusCode.ERROR, message: type });
          throw error;
        } finally {
          span.end();
        }
      },
    );
  });
}
