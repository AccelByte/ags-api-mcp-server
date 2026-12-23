// Copyright (c) 2026 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios from "axios";
import express from "express";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

import { logger } from "../../../../src/logger.js";
import type { Config } from "../../../../src/v2/config.js";
import registerMcpRoutes from "../../../../src/v2/mcp/routes.js";
import createServer from "../../../../src/v2/mcp/server.js";

// A literal address, so the SSRF guard needs no DNS. Nothing is sent.
const AGS_URL = "https://203.0.113.1";

const spec = `openapi: 3.0.0
info: { title: Demo, version: 1.0.0 }
paths:
  /items:
    post:
      responses: { '200': { description: OK } }
  /users/{userId}/items:
    delete:
      parameters:
        - { name: userId, in: path, required: true, schema: { type: string } }
      responses: { '200': { description: OK } }
`;

type Answer = { action: "accept" | "decline" | "cancel" };

describe("run-apis write approval over HTTP", () => {
  const originalAdapter = axios.defaults.adapter;
  let specsDir: string;
  let http: Server;
  let url: URL;
  let downstreamCalls = 0;

  before(async () => {
    specsDir = await mkdtemp(join(tmpdir(), "run-apis-approval-"));
    await writeFile(join(specsDir, "demo.yaml"), spec);
    axios.defaults.adapter = async (config) => {
      downstreamCalls += 1;
      return { data: {}, status: 200, statusText: "OK", headers: {}, config };
    };
    const config = {
      mcp: { enableRenderTools: false, allowDirectPins: false },
      openapi: {
        specsDir,
        searchLimit: 10,
        maxSearchLimit: 50,
        runTimeoutMs: 15_000,
        maxRunTimeoutMs: 60_000,
        serverUrl: AGS_URL,
        includeWriteRequests: true,
      },
    } as Config;
    const app = express();
    app.use(express.json());
    registerMcpRoutes(
      app,
      (context) => createServer("test", "1", config, context),
      { defaultAgsBaseUrl: AGS_URL },
    );
    await new Promise<void>((resolve) => {
      http = app.listen(0, "127.0.0.1", resolve);
    });
    const { port } = http.address() as { port: number };
    url = new URL(`http://127.0.0.1:${port}/mcp`);
  });

  after(async () => {
    axios.defaults.adapter = originalAdapter;
    await new Promise((resolve) => {
      http.close(resolve);
    });
    await rm(specsDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    downstreamCalls = 0;
  });

  async function postItem(
    mode: "auto" | "legacy",
    answer: Answer | null,
    args: Record<string, unknown> = {},
  ) {
    const client = new Client(
      { name: "test-client", version: "1" },
      {
        capabilities: answer ? { elicitation: { form: {} } } : {},
        versionNegotiation: { mode },
      },
    );
    let prompts = 0;
    let prompt: unknown;
    if (answer) {
      client.setRequestHandler("elicitation/create", async ({ params }) => {
        prompts += 1;
        prompt = params;
        assert.equal(downstreamCalls, 0, "asked only after calling AGS");
        return answer;
      });
    }
    await client.connect(new StreamableHTTPClientTransport(url));
    try {
      const result = await client.callTool({
        name: "run-apis",
        arguments: { apiId: "demo:POST:/items", ...args },
      });
      const { error } = (result.structuredContent ?? {}) as {
        error?: { message: string };
      };
      return {
        prompts,
        prompt,
        isError: result.isError,
        message: error?.message,
      };
    } finally {
      await client.close();
    }
  }

  test("2026-07-28: asks the user, then sends the approved write once", async () => {
    const result = await postItem("auto", { action: "accept" });

    assert.equal(result.prompts, 1);
    assert.equal(result.message, undefined);
    assert.equal(downstreamCalls, 1);
  });

  test("a write named by apiId needs approval whatever method is claimed", async () => {
    const result = await postItem(
      "auto",
      { action: "decline" },
      { method: "GET" },
    );

    assert.equal(result.prompts, 1);
    assert.equal(result.message, "User did not allow this POST API request.");
    assert.equal(downstreamCalls, 0);
  });

  test("the prompt names the request and has no field to fill in", async () => {
    const { prompt } = await postItem(
      "auto",
      { action: "decline" },
      {
        apiId: "demo:DELETE:/users/{userId}/items",
        pathParams: { userId: "a b/c" },
      },
    );
    const { message, requestedSchema } = prompt as {
      message: string;
      requestedSchema: unknown;
    };

    assert.equal(message, `Allow DELETE ${AGS_URL}/users/a%20b%2Fc/items?`);
    assert.deepEqual(requestedSchema, { type: "object", properties: {} });
  });

  const refusals: Answer[] = [{ action: "decline" }, { action: "cancel" }];
  refusals.forEach((answer) => {
    test(`2026-07-28: sends nothing on ${JSON.stringify(answer)}`, async () => {
      const result = await postItem("auto", answer);

      assert.equal(result.prompts, 1);
      assert.equal(result.message, "User did not allow this POST API request.");
      assert.equal(downstreamCalls, 0);
    });
  });

  test("an explicit allow is honoured without asking", async () => {
    const allowed = await postItem(
      "auto",
      { action: "decline" },
      { allow: true },
    );
    assert.equal(allowed.prompts, 0);
    assert.equal(downstreamCalls, 1);

    const refused = await postItem(
      "auto",
      { action: "accept" },
      { allow: false },
    );
    assert.equal(refused.prompts, 0);
    assert.equal(downstreamCalls, 1);
  });

  [{}, { allow: true }].forEach((args) => {
    test(`a missing path parameter is logged once, given ${JSON.stringify(args)}`, async () => {
      const error = mock.method(logger, "error", () => {});
      try {
        await postItem(
          "auto",
          { action: "accept" },
          { apiId: "demo:DELETE:/users/{userId}/items", ...args },
        );
        const failures = error.mock.calls.filter(
          (call) =>
            (call.arguments as unknown[])[1] ===
            "run-apis path resolution failure",
        );
        assert.equal(failures.length, 1);
        assert.equal(downstreamCalls, 0);
      } finally {
        error.mock.restore();
      }
    });
  });

  // 2025-era clients declare capabilities only on `initialize`, which this
  // stateless server has forgotten by the time a tool runs.
  const cannotAsk: ["auto" | "legacy", Answer | null][] = [
    ["auto", null],
    ["legacy", { action: "accept" }],
  ];
  cannotAsk.forEach(([mode, answer]) => {
    test(`tells the model to ask when the client cannot be prompted (${mode})`, async () => {
      const result = await postItem(mode, answer);

      assert.match(result.message ?? "", /provide the "allow" argument/);
      assert.equal(result.prompts, 0);
      assert.equal(downstreamCalls, 0);
    });
  });
});
