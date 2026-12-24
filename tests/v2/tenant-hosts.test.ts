// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isTenantHost,
  parseTenantParentDomains,
} from "../../src/v2/tenant-hosts.js";

test("parseTenantParentDomains trims, lowercases and drops empty entries", () => {
  assert.deepEqual(
    parseTenantParentDomains(" Prod.Example.io , .stage.example.io.,, "),
    ["prod.example.io", "stage.example.io"],
  );
  assert.deepEqual(parseTenantParentDomains(""), []);
});

test("isTenantHost matches strict subdomains only", () => {
  const parents = ["prod.example.io"];
  assert.equal(isTenantHost("ns.prod.example.io", parents), true);
  assert.equal(isTenantHost("NS.Prod.Example.io", parents), true);
  assert.equal(isTenantHost("prod.example.io", parents), false);
  assert.equal(isTenantHost("evilprod.example.io", parents), false);
  assert.equal(isTenantHost("development.example.io", parents), false);
});
