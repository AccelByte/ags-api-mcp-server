// Copyright (c) 2026 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios from "axios";

import type { Config } from "../../../../src/v2/config.js";
import getOrCreateOpenApiTools from "../../../../src/v2/mcp/tools/openapi-tools-factory.js";

const API_ID = "demo:GET:/items";

function spec(servers = ""): string {
  return `openapi: 3.0.0
info: { title: Demo, version: 1.0.0 }
${servers}
paths:
  /items:
    get:
      responses: { '200': { description: OK } }
`;
}

function configFor(specsDir: string, serverUrl: string): Config {
  return {
    openapi: {
      specsDir,
      searchLimit: 10,
      maxSearchLimit: 50,
      runTimeoutMs: 15_000,
      maxRunTimeoutMs: 60_000,
      serverUrl,
      includeWriteRequests: true,
    },
  } as Config;
}

describe("getOrCreateOpenApiTools across tenants", () => {
  const originalAdapter = axios.defaults.adapter;
  const dirs: string[] = [];

  async function specsDirWith(content: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "openapi-tools-factory-"));
    dirs.push(dir);
    await writeFile(join(dir, "demo.yaml"), content);
    return dir;
  }

  before(() => {
    axios.defaults.adapter = async (config) => ({
      data: { url: config.url, authorization: config.headers.Authorization },
      status: 200,
      statusText: "OK",
      headers: {},
      config,
    });
  });

  after(async () => {
    axios.defaults.adapter = originalAdapter;
    await Promise.all(
      dirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  test("concurrent requests each call their own tenant's host with their own token", async () => {
    const specsDir = await specsDirWith(spec());
    const results = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        // Literal addresses, so the SSRF guard needs no DNS. Nothing is sent.
        const host = `https://203.0.113.${(i % 4) + 1}`;
        const tools = await getOrCreateOpenApiTools(configFor(specsDir, host));
        const result = (await tools.runApi(
          { apiId: API_ID, useAccessToken: true },
          undefined,
          `token${i}`,
        )) as { response: { data: { url: string; authorization: string } } };
        return { i, host, data: result.response.data };
      }),
    );

    results.forEach(({ i, host, data }) => {
      assert.equal(data.url, `${host}/items`);
      assert.equal(data.authorization, `Bearer token${i}`);
    });
  });

  test("search and describe report the caller's host, not the first caller's", async () => {
    const specsDir = await specsDirWith(spec());
    await getOrCreateOpenApiTools(configFor(specsDir, "https://first.invalid"));
    const tools = await getOrCreateOpenApiTools(
      configFor(specsDir, "https://second.invalid"),
    );

    const search = (await tools.searchApis({ query: "items" })) as {
      results: { servers: string[] }[];
    };
    const described = (await tools.describeApi({ apiId: API_ID })) as {
      servers: string[];
    };

    assert.deepEqual(search.results[0].servers, ["https://second.invalid"]);
    assert.deepEqual(described.servers, ["https://second.invalid"]);
  });

  test("servers declared by the spec are still reported", async () => {
    const specsDir = await specsDirWith(
      spec("servers: [{ url: https://declared.invalid }]"),
    );
    const tools = await getOrCreateOpenApiTools(
      configFor(specsDir, "https://tenant.invalid"),
    );
    const described = (await tools.describeApi({ apiId: API_ID })) as {
      servers: string[];
    };

    assert.deepEqual(described.servers, ["https://declared.invalid"]);
  });
});
