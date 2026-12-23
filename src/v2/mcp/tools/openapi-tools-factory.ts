// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import { OpenApiTools } from "../../../tools/openapi-tools.js";
import type { Config } from "../../config.js";

let cached: { key: string; tools: Promise<OpenApiTools> } | null = null;

async function loadOpenApiTools(config: Config): Promise<OpenApiTools> {
  const tools = new OpenApiTools({
    specsDir: config.openapi.specsDir,
    defaultSearchLimit: config.openapi.searchLimit,
    maxSearchLimit: config.openapi.maxSearchLimit,
    defaultRunTimeoutMs: config.openapi.runTimeoutMs,
    maxRunTimeoutMs: config.openapi.maxRunTimeoutMs,
    defaultServerUrl: config.openapi.serverUrl,
    includeWriteRequests: config.openapi.includeWriteRequests,
    loadSpecs: false,
  });
  await tools.loadSpecsAsync();
  return tools;
}

/**
 * The specs are loaded once and shared. The server URL is the caller's tenant
 * in hosted mode, so it is never part of the shared state: each call gets its
 * own view, or one tenant's token would be sent to another tenant's host.
 */
async function getOrCreateOpenApiTools(config: Config): Promise<OpenApiTools> {
  const { serverUrl, ...shared } = config.openapi;
  const key = JSON.stringify(shared);

  if (cached?.key !== key) {
    const tools = loadOpenApiTools(config);
    cached = { key, tools };
    // A failed load is retried by the next request instead of being kept.
    tools.catch(() => {
      if (cached?.tools === tools) cached = null;
    });
  }

  return (await cached.tools).withDefaultServerUrl(serverUrl);
}

export { getOrCreateOpenApiTools };

export default getOrCreateOpenApiTools;
