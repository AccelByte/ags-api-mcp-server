import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";

import type { Config } from "../../../../src/v2/config.js";
import createServer from "../../../../src/v2/mcp/server.js";

const spec = `openapi: 3.0.0
info: { title: Demo, version: 1.0.0 }
servers: [{ url: https://ags.invalid }]
paths:
  /items:
    get:
      summary: List items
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

describe("search-apis query length", () => {
  let specsDir: string;
  let server: McpServer;
  let client: Client;

  before(async () => {
    specsDir = await mkdtemp(join(tmpdir(), "search-apis-limit-"));
    await writeFile(join(specsDir, "demo.yaml"), spec);
    server = await createServer("test", "1", testConfig(specsDir));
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
    await rm(specsDir, { recursive: true, force: true });
  });

  const search = (query: string) =>
    client.callTool({ name: "search-apis", arguments: { query } });

  test("rejects a query over 500 characters, naming the limit", async () => {
    const result = await search("a".repeat(501));
    assert.equal(result.isError, true);
    const [content] = result.content as { type: string; text: string }[];
    assert.match(content?.text ?? "", /query.*500 characters/);
  });

  test("accepts a 500-character query", async () => {
    const result = await search("items ".repeat(84).slice(0, 500));
    assert.notEqual(result.isError, true);
  });
});
