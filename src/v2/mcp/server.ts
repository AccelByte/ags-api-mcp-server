// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import { McpServer, type ListToolsResult } from "@modelcontextprotocol/server";

import { Config } from "../config.js";
import log from "../logger.js";
import { registerRendererResource } from "./renderer-resource.js";
import { McpRequestContext } from "./routes.js";
import setupApiTools from "./tools/api.js";
import { getOrCreateOpenApiTools } from "./tools/openapi-tools-factory.js";
import setupAuthTools from "./tools/auth.js";
import setupWorkflows from "./prompts/workflows.js";
import setupPlaybooks from "./prompts/playbooks.js";
import setupRenderTools from "./tools/renderers/index.js";
import traceToolCalls from "./tool-tracing.js";

type ListToolsHandler = (
  ...args: unknown[]
) => ListToolsResult | Promise<ListToolsResult>;

/**
 * Drops the `$schema` that the SDK's zod `toJSONSchema` call stamps on each
 * `outputSchema` (2020-12 since SDK v2, draft-07 before); clients whose validator
 * supports only one dialect reject the other. The SDK has no hook for this, so
 * the `tools/list` handler is wrapped directly.
 */
let warnedNoListTools = false;

function stripOutputSchemaDialect(server: McpServer): void {
  const method = "tools/list";
  const handlers =
    // eslint-disable-next-line no-underscore-dangle
    (
      server.server as unknown as {
        _requestHandlers: Map<string, ListToolsHandler>;
      }
    )._requestHandlers;
  const listTools = handlers?.get(method);
  if (!listTools) {
    // A server is built per request: warn once, not on every POST.
    if (!warnedNoListTools) {
      warnedNoListTools = true;
      log.warn(
        { method },
        "SDK tools/list handler not found; outputSchema $schema is not stripped",
      );
    }
    return;
  }

  handlers.set(method, async (...args) => {
    const result = await listTools(...args);
    return {
      ...result,
      tools: result.tools.map((tool) => {
        if (!tool.outputSchema) return tool;
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { $schema, ...outputSchema } = tool.outputSchema;
        return { ...tool, outputSchema };
      }),
    };
  });
}

/**
 * Advertises the tool, prompt and resource lists as fixed. The SDK turns
 * `listChanged` on as soon as one is registered, but a server here is built per
 * request and never changes its lists, so no change event can ever be sent.
 * Left on, it makes 2026-07-28 clients hold a `subscriptions/listen` stream
 * open for the whole session, waiting for events that never come.
 */
function advertiseFixedLists(server: McpServer): void {
  const capabilities = server.server.getCapabilities();
  server.server.registerCapabilities({
    ...(capabilities.tools && {
      tools: { ...capabilities.tools, listChanged: false },
    }),
    ...(capabilities.prompts && {
      prompts: { ...capabilities.prompts, listChanged: false },
    }),
    ...(capabilities.resources && {
      resources: { ...capabilities.resources, listChanged: false },
    }),
  });
}

/**
 * Creates a new MCP server instance with tools and prompts registered.
 *
 * @param name - Server name
 * @param version - Server version
 * @param config - Application configuration
 * @param requestContext - Per-request context (optional, used in hosted mode)
 */
async function createServer(
  name: string,
  version: string,
  config: Config,
  requestContext?: McpRequestContext,
): Promise<McpServer> {
  const server = new McpServer({ name, version });

  // Determine the effective AGS base URL:
  // 1. From request context (hosted mode)
  // 2. From static config (non-hosted mode)
  const effectiveAgsBaseUrl =
    requestContext?.agsBaseUrl || config.openapi.serverUrl;

  // Create a merged config with the effective AGS base URL
  const effectiveConfig: Config = {
    ...config,
    openapi: {
      ...config.openapi,
      serverUrl: effectiveAgsBaseUrl,
    },
  };

  const openApiTools = await getOrCreateOpenApiTools(effectiveConfig);

  // Pass namespace from requestContext to setupApiTools for default path param
  await setupApiTools(
    server,
    effectiveConfig,
    openApiTools,
    requestContext?.namespace,
  );
  setupAuthTools(server);
  await setupWorkflows(server);
  await setupPlaybooks(server);

  if (effectiveConfig.mcp.enableRenderTools) {
    setupRenderTools(
      server,
      openApiTools,
      requestContext?.namespace,
      effectiveConfig.mcp.allowDirectPins,
    );
    await registerRendererResource(server);
  }

  advertiseFixedLists(server);
  stripOutputSchemaDialect(server);
  traceToolCalls(server);

  return server;
}

export default createServer;
