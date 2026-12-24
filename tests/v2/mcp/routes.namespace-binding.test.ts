// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/server";
import express from "express";
import jwt from "jsonwebtoken";

import { resolveAgsHost } from "../../../src/v2/auth/host-resolver.js";
import registerMcpRoutes from "../../../src/v2/mcp/routes.js";
import securityLog from "../../../src/v2/security-logger.js";

const TENANT_HOST = "teststudio-alpha.example.io";
// The fixture's tenant parent, standing in for Shared Cloud's.
const TENANT_PARENTS = ["example.io"];

let httpServer: http.Server | undefined;
let factoryCalls = 0;
let suspicious: ReturnType<typeof mock.method>;

beforeEach(() => {
  factoryCalls = 0;
  suspicious = mock.method(securityLog, "suspiciousRequest", () => {});
});

afterEach(async () => {
  suspicious.mock.restore();
  const listening = httpServer;
  httpServer = undefined;
  if (listening) {
    await new Promise<void>((resolve) => listening.close(() => resolve()));
  }
});

async function serve({
  hostedMode,
  enableAuth,
  validateTokenIssuer = false,
  tenantParentDomains = TENANT_PARENTS,
}: {
  hostedMode: boolean;
  enableAuth: boolean;
  validateTokenIssuer?: boolean;
  /** `null` leaves the option out, so the built-in default applies. */
  tenantParentDomains?: readonly string[] | null;
}): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use(
    resolveAgsHost({
      enabled: hostedMode,
      validateTokenIssuer,
      allowParentDomainIssuer: false,
    }),
  );
  registerMcpRoutes(
    app,
    async () => {
      factoryCalls += 1;
      return new McpServer({ name: "test", version: "1" });
    },
    {
      path: "/mcp",
      enableAuth,
      hostedMode,
      defaultAgsBaseUrl: `https://${TENANT_HOST}`,
      mcpServerUrl: "https://mcp.example.io",
      ...(tenantParentDomains ? { tenantParentDomains } : {}),
    },
  );
  httpServer = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = httpServer.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

// The binding only reads the issuer, before the token is verified, so the
// token need not be validly signed.
function tokenIssuedBy(iss: string): string {
  return jwt.sign({ iss }, "not-verified-here");
}

async function initialize(
  url: string,
  { host = TENANT_HOST, token }: { host?: string; token?: string } = {},
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-Forwarded-Host": host,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    }),
  });
}

function loggedReasons(): string[] {
  return suspicious.mock.calls.map(
    (call) => (call.arguments[0] as { reason: string }).reason,
  );
}

describe("hosted mode binds the route namespace to the host and token", () => {
  test("a namespace that differs from the host is rejected before auth", async () => {
    const base = await serve({ hostedMode: true, enableAuth: true });
    const response = await initialize(`${base}/mcp/teststudio-beta`, {
      token: tokenIssuedBy("https://example.io/teststudio-alpha"),
    });
    // 403, not the 401 token verification would give: it never ran.
    assert.equal(response.status, 403);
    assert.deepEqual(loggedReasons(), ["namespace_host_mismatch"]);
    assert.equal(factoryCalls, 0);
  });

  test("a namespaced issuer that names another namespace is rejected (host issuer check off)", async () => {
    const base = await serve({ hostedMode: true, enableAuth: true });
    const response = await initialize(`${base}/mcp/teststudio-alpha`, {
      token: tokenIssuedBy("https://example.io/teststudio-beta"),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(loggedReasons(), ["namespace_issuer_mismatch"]);
    assert.equal(factoryCalls, 0);
  });

  test("with the default issuer check on, that issuer is rejected before the binding", async () => {
    const base = await serve({
      hostedMode: true,
      enableAuth: true,
      validateTokenIssuer: true,
    });
    const response = await initialize(`${base}/mcp/teststudio-alpha`, {
      token: tokenIssuedBy("https://example.io/teststudio-beta"),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(loggedReasons(), ["issuer_host_mismatch"]);
    assert.equal(factoryCalls, 0);
  });

  test("a matching namespace and issuer pass the binding", async () => {
    // Auth is off so the token is never verified: with auth on, verification
    // would go on to look up the tenant's signing keys over the network.
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/teststudio-alpha`, {
      token: tokenIssuedBy("https://example.io/teststudio-alpha"),
    });
    assert.equal(response.status, 200);
    assert.equal(factoryCalls, 1);
    assert.deepEqual(loggedReasons(), []);
  });

  test("the binding also guards the hosted route without auth", async () => {
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/teststudio-beta`);
    assert.equal(response.status, 403);
    assert.deepEqual(loggedReasons(), ["namespace_host_mismatch"]);
    assert.equal(factoryCalls, 0);
  });

  test("a matching namespace is served", async () => {
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/teststudio-alpha`);
    assert.equal(response.status, 200);
    assert.equal(factoryCalls, 1);
    assert.deepEqual(loggedReasons(), []);
  });

  test("an issuer on the tenant host itself names no namespace", async () => {
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/teststudio-alpha`, {
      token: tokenIssuedBy(`https://${TENANT_HOST}/iam`),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(loggedReasons(), []);
  });

  test("invalid namespace syntax keeps its own 400, not a binding rejection", async () => {
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/bad.ns`);
    assert.equal(response.status, 400);
    assert.deepEqual(loggedReasons(), []);
    assert.equal(factoryCalls, 0);
  });

  test("a deeper host under a tenant parent is still bound to its leading label", async () => {
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/teststudio-alpha`, {
      host: `evil.${TENANT_HOST}`,
    });
    assert.equal(response.status, 403);
    assert.deepEqual(loggedReasons(), ["namespace_host_mismatch"]);
    assert.equal(factoryCalls, 0);
  });

  test("standalone mode does not bind the namespace", async () => {
    const base = await serve({ hostedMode: false, enableAuth: false });
    const response = await initialize(`${base}/mcp/teststudio-beta`, {
      token: tokenIssuedBy("https://example.io/teststudio-alpha"),
    });
    assert.equal(response.status, 200);
    assert.equal(factoryCalls, 1);
    assert.deepEqual(loggedReasons(), []);
  });
});

describe("hosted mode leaves hosts without a namespace unbound", () => {
  test("an environment host serves any namespace", async () => {
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/abtestdewa`, {
      host: "development.accelbyte.io",
      token: tokenIssuedBy("https://development.accelbyte.io"),
    });
    assert.equal(response.status, 200);
    assert.equal(factoryCalls, 1);
    assert.deepEqual(loggedReasons(), []);
  });

  test("an issuer on that host is not read as a namespace", async () => {
    // A token from the namespaced sign-in on the host itself may name the
    // namespace the user signed in to, not the one they work on.
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/abtestdewa`, {
      host: "development.accelbyte.io",
      token: tokenIssuedBy("https://development.accelbyte.io/publisherns"),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(loggedReasons(), []);
  });

  test("a tokenless request there gets the 401 that starts OAuth, not a 403", async () => {
    const base = await serve({ hostedMode: true, enableAuth: true });
    const response = await initialize(`${base}/mcp/abtestdewa`, {
      host: "development.accelbyte.io",
    });
    assert.equal(response.status, 401);
    assert.ok(response.headers.get("www-authenticate"));
    assert.deepEqual(loggedReasons(), []);
    assert.equal(factoryCalls, 0);
  });

  test("a private-cloud host serves any namespace", async () => {
    const base = await serve({ hostedMode: true, enableAuth: false });
    const response = await initialize(`${base}/mcp/somegame`, {
      host: "dev.krafton.accelbyte.io",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(loggedReasons(), []);
  });

  test("by default, Shared Cloud tenant hosts are bound", async () => {
    const base = await serve({
      hostedMode: true,
      enableAuth: false,
      tenantParentDomains: null,
    });
    const response = await initialize(`${base}/mcp/teststudio-beta`, {
      host: "teststudio-alpha.prod.gamingservices.accelbyte.io",
    });
    assert.equal(response.status, 403);
    assert.deepEqual(loggedReasons(), ["namespace_host_mismatch"]);
    assert.equal(factoryCalls, 0);
  });

  test("by default, a Shared Cloud root host is not bound", async () => {
    const base = await serve({
      hostedMode: true,
      enableAuth: false,
      tenantParentDomains: null,
    });
    const response = await initialize(`${base}/mcp/foundations`, {
      host: "prod.gamingservices.accelbyte.io",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(loggedReasons(), []);
  });

  test("an empty tenant parent list binds no host", async () => {
    const base = await serve({
      hostedMode: true,
      enableAuth: false,
      tenantParentDomains: [],
    });
    const response = await initialize(`${base}/mcp/teststudio-beta`);
    assert.equal(response.status, 200);
    assert.deepEqual(loggedReasons(), []);
  });
});
