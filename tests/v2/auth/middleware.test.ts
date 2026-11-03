import {
  test,
  describe,
  before,
  after,
  beforeEach,
  afterEach,
  mock,
} from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import jwt from "jsonwebtoken";

import setAuthFromToken, {
  setJwksUriCacheForTests,
  clearJwksUriCacheForTests,
} from "../../../src/v2/auth/middleware.js";
import securityLog from "../../../src/v2/security-logger.js";

// ---------------------------------------------------------------------------
// Helpers: generate an RSA key pair and build a minimal JWKS endpoint
// ---------------------------------------------------------------------------

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const KID = "test-kid-001";

/** Convert PEM → JWK for the JWKS response */
function pemToJwk(pem: string, kid: string) {
  const key = crypto.createPublicKey(pem);
  const jwk = key.export({ format: "jwk" });
  return { ...jwk, kid, use: "sig", alg: "RS256" };
}

function signToken(
  payload: Record<string, unknown>,
  options: { kid?: string; algorithm?: jwt.Algorithm; expiresIn?: jwt.SignOptions["expiresIn"] } = {},
) {
  const kid = options.kid ?? KID;
  const algorithm = options.algorithm ?? "RS256";
  const expiresIn = options.expiresIn ?? "1h";
  return jwt.sign(payload, privateKey, {
    algorithm,
    keyid: kid,
    expiresIn,
  });
}

// ---------------------------------------------------------------------------
// Local HTTP server that acts as the JWKS / discovery endpoint
// ---------------------------------------------------------------------------

let server: http.Server;
let agsBaseUrl: string;

async function startMockServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");

      if (req.url === "/.well-known/oauth-authorization-server") {
        res.end(JSON.stringify({ jwks_uri: `${agsBaseUrl}/jwks` }));
        return;
      }

      if (req.url === "/jwks") {
        res.end(JSON.stringify({ keys: [pemToJwk(publicKey, KID)] }));
        return;
      }

      res.statusCode = 404;
      res.end("{}");
    });

    server.once("error", reject);

    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address() as { port: number };
      agsBaseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
}

async function stopMockServer(): Promise<void> {
  if (!server?.listening) {
    return;
  }

  return new Promise((resolve) => server.close(() => resolve()));
}

// ---------------------------------------------------------------------------
// Minimal Express-compatible request / response / next stubs
// ---------------------------------------------------------------------------

function createReq(authHeader?: string) {
  return {
    headers: { authorization: authHeader },
    ip: "127.0.0.1",
    path: "/mcp",
    ags: undefined as { baseUrl: string } | undefined,
  } as any;
}

function createRes() {
  let _status = 200;
  let _body: any;
  return {
    status(code: number) {
      _status = code;
      return this;
    },
    json(body: any) {
      _body = body;
      return this;
    },
    get statusCode() {
      return _status;
    },
    get body() {
      return _body;
    },
  } as any;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// The mock serves JWKS over plain HTTP on 127.0.0.1, which discovery's SSRF and
// HTTPS guards refuse. Seeding the JWKS URI cache skips discovery so these
// suites reach signature verification; the guards have their own suite below.
async function startMockServerWithSeededJwksUri(): Promise<void> {
  if (!server?.listening) {
    await startMockServer();
  }
  setJwksUriCacheForTests(agsBaseUrl, `${agsBaseUrl}/jwks`);
}

async function stopMockServerAndClearJwksUri(): Promise<void> {
  clearJwksUriCacheForTests();
  await stopMockServer();
}

describe("setAuthFromToken middleware", () => {
  before(startMockServerWithSeededJwksUri);
  after(stopMockServerAndClearJwksUri);

  test("accepts a valid JWT with correct RS256 signature", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const token = signToken({
      client_id: "my-client",
      scope: "read write",
      iss: agsBaseUrl,
    });

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.ok(nextCalled, "next() should be called");
    assert.equal(req.auth?.clientId, "my-client");
    assert.deepEqual(req.auth?.scopes, ["read", "write"]);
  });

  test("rejects a JWT with invalid signature (401)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const { privateKey: otherKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const forgedToken = jwt.sign(
      { client_id: "evil", scope: "admin", iss: agsBaseUrl },
      otherKey,
      { algorithm: "RS256", keyid: KID, expiresIn: "1h" },
    );

    const req = createReq(`Bearer ${forgedToken}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, "next() should NOT be called");
    assert.equal(res.statusCode, 401);
  });

  test("rejects an expired JWT (401)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    // Expire well beyond the 30s clock tolerance
    const token = jwt.sign(
      { client_id: "c", scope: "read", iss: agsBaseUrl, exp: Math.floor(Date.now() / 1000) - 120 },
      privateKey,
      { algorithm: "RS256", keyid: KID },
    );

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  test("rejects a JWT with missing kid (401)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const token = jwt.sign(
      { client_id: "c", scope: "read", iss: agsBaseUrl },
      privateKey,
      { algorithm: "RS256", expiresIn: "1h" }, // no keyid
    );

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  test("rejects a JWT with unknown kid (401)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const token = signToken(
      { client_id: "c", scope: "read", iss: agsBaseUrl },
      { kid: "unknown-kid-999" },
    );

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  test("rejects a JWT whose issuer does not match agsBaseUrl (401)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const token = signToken({
      client_id: "c",
      scope: "read",
      iss: "https://attacker.example.com",
    });

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  test("rejects malformed Bearer token that is not a JWT (401)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const req = createReq("Bearer notajwt");
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, "next() must NOT be called for malformed bearer");
    assert.equal(res.statusCode, 401);
    assert.equal(res.body?.error, "Unauthorized");
  });

  test("rejects HS256 forged JWT (attacker-controlled HMAC secret) (401)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });

    const forgedToken = jwt.sign(
      {
        iss: agsBaseUrl,
        sub: "admin@development.accelbyte.io",
        client_id: "forged-client",
        scope: "admin mcp:write mcp:read",
      },
      "completely-random-secret",
      { algorithm: "HS256", keyid: "forged-key-id", expiresIn: "1h" },
    );

    const req = createReq(`Bearer ${forgedToken}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, "next() must NOT be called for forged HS256 token");
    assert.equal(res.statusCode, 401);
  });

  test("calls next() without auth when no Authorization header present", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const req = createReq(undefined);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.ok(nextCalled, "next() should be called");
    assert.equal(req.auth, undefined);
  });

  test("rejects non-Bearer schemes (Basic, Digest, etc.) with 401", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });
    const req = createReq("Basic abc123");
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, "next() must NOT be called for unsupported scheme");
    assert.equal(res.statusCode, 401);
    assert.equal(res.body?.error, "Unauthorized");
  });
});

describe("setAuthFromToken with audience validation", () => {
  before(startMockServerWithSeededJwksUri);
  after(stopMockServerAndClearJwksUri);

  test("accepts token with matching audience", async () => {
    const middleware = setAuthFromToken({
      defaultAgsBaseUrl: agsBaseUrl,
      audience: "ags-api-mcp-server",
    });
    const token = signToken({
      client_id: "c",
      scope: "read",
      iss: agsBaseUrl,
      aud: "ags-api-mcp-server",
    });

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.ok(nextCalled);
    assert.equal(req.auth?.clientId, "c");
  });

  test("rejects token with wrong audience (401)", async () => {
    const middleware = setAuthFromToken({
      defaultAgsBaseUrl: agsBaseUrl,
      audience: "ags-api-mcp-server",
    });
    const token = signToken({
      client_id: "c",
      scope: "read",
      iss: agsBaseUrl,
      aud: "some-other-service",
    });

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });
});

describe("algorithm confusion attack prevention", () => {
  before(async () => {
    if (!server?.listening) {
      await startMockServer();
    }
  });
  after(async () => stopMockServer());

  test("rejects HS256 token signed with public key as HMAC secret (algorithm confusion)", async () => {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: agsBaseUrl });

    // Attack scenario: sign with HS256 using the RSA public key as HMAC secret
    const maliciousToken = jwt.sign(
      { client_id: "attacker", scope: "admin", iss: agsBaseUrl },
      publicKey,
      { algorithm: "HS256", keyid: KID, expiresIn: "1h" },
    );

    const req = createReq(`Bearer ${maliciousToken}`);
    const res = createRes();
    let nextCalled = false;

    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, "Should reject HS256 tokens");
    assert.equal(res.statusCode, 401);
  });
});

// ---------------------------------------------------------------------------
// allowParentDomainIssuer wired through full JWKS-verified pipeline
//
// Covers the [HIGH] gap surfaced by code review on PR #48: the
// `host-resolver.test.ts` "resolveAgsHost - allowParentDomainIssuer ×
// validateTokenIssuer" suite only exercises the early host pre-check, which
// strips the signature. A request that passes there can still be rejected
// inside `setAuthFromToken` if the option is not also wired into the
// JWKS-verified issuer comparison. These tests close that loop by signing a
// real RS256 token, having `setAuthFromToken` discover the mock JWKS, and
// asserting the request is accepted (or rejected) based on the option.
//
// To use synthetic hostnames (so the parent-domain comparison has something
// to chew on — IPs have no parent), we pre-populate the JWKS-URI cache via a
// test-only seam. That short-circuits the discovery fetch and SSRF guard for
// the synthetic hostname while the actual JWKS still lives on the real
// 127.0.0.1 mock.
// ---------------------------------------------------------------------------

describe("setAuthFromToken - allowParentDomainIssuer end-to-end (JWKS-verified)", () => {
  // Strict subdomain of the issuer host below (validateUrlMatchesIssuer
  // requires endsWith(`.${issuerHost}`), not bare suffix).
  const SYNTH_DERIVED_BASE = "https://env.parent.example.test";
  const SYNTH_PARENT_ISSUER = "https://parent.example.test";

  before(async () => {
    if (!server?.listening) {
      await startMockServer();
    }
    // Point the synthetic derived URL at the real local JWKS server. The
    // issuer-comparison path doesn't fetch anything against this URL — it
    // just compares hostnames — so a 127.0.0.1 JWKS endpoint is sufficient.
    setJwksUriCacheForTests(SYNTH_DERIVED_BASE, `${agsBaseUrl}/jwks`);
  });
  after(async () => {
    clearJwksUriCacheForTests();
    await stopMockServer();
  });

  test("accepts parent-domain issuer when allowParentDomainIssuer=true", async () => {
    const middleware = setAuthFromToken({
      defaultAgsBaseUrl: SYNTH_DERIVED_BASE,
      allowParentDomainIssuer: true,
    });
    const token = signToken({
      client_id: "shared-auth-client",
      scope: "read",
      iss: SYNTH_PARENT_ISSUER,
    });

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;
    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.ok(nextCalled, "next() must be called for parent-domain issuer with flag on");
    assert.equal(req.auth?.clientId, "shared-auth-client");
  });

  test("rejects parent-domain issuer when allowParentDomainIssuer is unset (default false)", async () => {
    const middleware = setAuthFromToken({
      defaultAgsBaseUrl: SYNTH_DERIVED_BASE,
      // allowParentDomainIssuer omitted → defaults to off
    });
    const token = signToken({
      client_id: "should-be-rejected",
      scope: "read",
      iss: SYNTH_PARENT_ISSUER,
    });

    const req = createReq(`Bearer ${token}`);
    const res = createRes();
    let nextCalled = false;
    await middleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false, "next() must NOT be called when flag is off");
    assert.equal(res.statusCode, 401);
  });
});

describe("discoverJwksUri jwks_uri SSRF guard", () => {
  const realFetch = globalThis.fetch;
  const realCrossDomain = process.env.ALLOW_CROSS_DOMAIN_JWKS;
  let metadataFetches: string[];
  let failureReasons: string[];

  // jwks-client fetches keys through node-fetch, which this stub can't see, so
  // tests observe whether discovery accepted and cached the URI instead.
  function serveDiscovery(jwksUri: string) {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        metadataFetches.push(url);
        return new Response(JSON.stringify({ jwks_uri: jwksUri }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
  }

  async function authenticate(baseUrl: string) {
    const middleware = setAuthFromToken({ defaultAgsBaseUrl: baseUrl });
    const req = createReq(`Bearer ${signToken({ iss: baseUrl })}`);
    const res = createRes();
    let nextCalled = false;
    await middleware(req, res, () => {
      nextCalled = true;
    });
    return { res, nextCalled };
  }

  beforeEach(() => {
    clearJwksUriCacheForTests();
    metadataFetches = [];
    failureReasons = [];
    mock.method(securityLog, "authFailure", (details: { reason: string }) => {
      failureReasons.push(details.reason);
    });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realCrossDomain === undefined) {
      delete process.env.ALLOW_CROSS_DOMAIN_JWKS;
    } else {
      process.env.ALLOW_CROSS_DOMAIN_JWKS = realCrossDomain;
    }
    mock.restoreAll();
    clearJwksUriCacheForTests();
  });

  // Distinct IP-literal base URLs: the per-URL discovery rate limit persists
  // across tests, and IP literals skip DNS in the metadata guard.
  const rejects = [
    {
      name: "rejects a loopback jwks_uri with the cross-domain flag on",
      flag: "true",
      baseUrl: "https://93.184.216.34",
      jwksUri: "https://localhost/jwks",
    },
    {
      name: "rejects a link-local jwks_uri with the cross-domain flag off",
      flag: undefined,
      baseUrl: "https://93.184.216.35",
      jwksUri: "https://169.254.169.254/jwks",
    },
    {
      name: "rejects a private RFC 1918 jwks_uri",
      flag: "true",
      baseUrl: "https://93.184.216.36",
      jwksUri: "https://10.0.0.5/jwks",
    },
  ];

  for (const { name, flag, baseUrl, jwksUri } of rejects) {
    test(name, async () => {
      if (flag === undefined) {
        delete process.env.ALLOW_CROSS_DOMAIN_JWKS;
      } else {
        process.env.ALLOW_CROSS_DOMAIN_JWKS = flag;
      }
      serveDiscovery(jwksUri);

      const first = await authenticate(baseUrl);
      assert.equal(first.nextCalled, false);
      assert.equal(first.res.statusCode, 401);
      assert.match(
        failureReasons[0] ?? "",
        /Refusing to fetch from private\/internal address/,
        "rejected by the private-address guard, not the host comparison",
      );

      // Not cached: a second request re-runs discovery.
      await authenticate(baseUrl);
      assert.equal(metadataFetches.length, 2);
    });
  }

  test("still accepts a public cross-domain jwks host with the flag on", async () => {
    process.env.ALLOW_CROSS_DOMAIN_JWKS = "true";
    serveDiscovery("https://keys.other.invalid/jwks");

    await authenticate("https://ns.base.invalid");

    // Discovery passed; the failure comes from the unreachable JWKS fetch.
    assert.equal(failureReasons.length, 1);
    assert.doesNotMatch(failureReasons[0], /Failed to discover JWKS URI/);
  });

  test("accepts a jwks_uri on the parent of a tenant subdomain", async () => {
    process.env.ALLOW_CROSS_DOMAIN_JWKS = "true";
    serveDiscovery("https://tenant.invalid/jwks");

    await authenticate("https://ns.tenant.invalid");

    assert.equal(failureReasons.length, 1);
    assert.doesNotMatch(failureReasons[0], /Failed to discover JWKS URI/);
  });
});
