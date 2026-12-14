// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  isTracingEnabled,
  onTracingShutdown,
  outgoingUrlWithoutQuery,
  shutdownTracing,
} from "../../src/v2/tracing.js";

describe("isTracingEnabled", () => {
  test("is off with no exporter configured", () => {
    assert.equal(isTracingEnabled({}), false);
  });

  test("is on when an OTLP endpoint is set", () => {
    assert.equal(
      isTracingEnabled({
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      }),
      true,
    );
    assert.equal(
      isTracingEnabled({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces",
      }),
      true,
    );
  });

  test("is on when a traces exporter is named", () => {
    assert.equal(isTracingEnabled({ OTEL_TRACES_EXPORTER: "console" }), true);
  });

  test("ignores blank values", () => {
    assert.equal(
      isTracingEnabled({
        OTEL_EXPORTER_OTLP_ENDPOINT: " ",
        OTEL_TRACES_EXPORTER: "",
      }),
      false,
    );
  });

  test("OTEL_SDK_DISABLED and a 'none' exporter win over an endpoint", () => {
    const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" };
    assert.equal(
      isTracingEnabled({ ...endpoint, OTEL_SDK_DISABLED: "TRUE" }),
      false,
    );
    assert.equal(
      isTracingEnabled({ ...endpoint, OTEL_TRACES_EXPORTER: "none" }),
      false,
    );
  });
});

describe("shutdownTracing", () => {
  test("resolves when no SDK was started", async () => {
    await shutdownTracing();
  });

  test("runs the hook once and swallows its failure", async () => {
    let calls = 0;
    onTracingShutdown(async () => {
      calls += 1;
      throw new Error("export failed");
    });
    await shutdownTracing();
    await shutdownTracing();
    assert.equal(calls, 1);
  });
});

describe("outgoingUrlWithoutQuery", () => {
  test("drops the query string", () => {
    assert.equal(
      outgoingUrlWithoutQuery({
        protocol: "https:",
        host: "dev.example.io",
        path: "/iam/v3/admin/users?emailAddress=a%40b.c",
      }),
      "https://dev.example.io/iam/v3/admin/users",
    );
  });

  test("keeps a path with no query unchanged", () => {
    assert.equal(
      outgoingUrlWithoutQuery({
        protocol: "https:",
        host: "dev.example.io",
        path: "/basic/v1/public/misc/time",
      }),
      "https://dev.example.io/basic/v1/public/misc/time",
    );
  });
});
