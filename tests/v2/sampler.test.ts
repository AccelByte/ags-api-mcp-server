// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  context,
  ROOT_CONTEXT,
  SpanKind,
  trace,
  TraceFlags,
} from "@opentelemetry/api";
import { SamplingDecision } from "@opentelemetry/sdk-trace";

import { createSampler, samplingRatio } from "../../src/v2/sampler.js";

// The ratio sampler XORs the trace id's four 32-bit words and compares the
// result with ratio * 2^32: these two land on either side of 0.5.
const LOW_TRACE_ID = "00000000000000000000000000000001";
const HIGH_TRACE_ID = "ffffffff000000000000000000000000";

function remoteParent(traceId: string, sampled: boolean) {
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId: "2222222222222222",
    traceFlags: sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: true,
  });
}

function decide(
  env: Record<string, string>,
  traceId: string,
  sampled: boolean,
) {
  const sampler = createSampler(env);
  assert.ok(sampler);
  return sampler.shouldSample(
    remoteParent(traceId, sampled),
    traceId,
    "POST /mcp",
    SpanKind.SERVER,
    {},
    [],
  ).decision;
}

describe("createSampler", () => {
  test("records an unsampled remote parent at the default ratio", () => {
    assert.equal(
      decide({}, HIGH_TRACE_ID, false),
      SamplingDecision.RECORD_AND_SAMPLED,
    );
  });

  test("a sampled flag cannot force recording above the ratio", () => {
    assert.equal(
      decide({ OTEL_TRACES_SAMPLER_ARG: "0" }, HIGH_TRACE_ID, true),
      SamplingDecision.NOT_RECORD,
    );
  });

  test("decides by trace id, the same way with or without the flag", () => {
    const env = { OTEL_TRACES_SAMPLER_ARG: "0.5" };
    for (const sampled of [true, false]) {
      assert.equal(
        decide(env, LOW_TRACE_ID, sampled),
        SamplingDecision.RECORD_AND_SAMPLED,
      );
      assert.equal(
        decide(env, HIGH_TRACE_ID, sampled),
        SamplingDecision.NOT_RECORD,
      );
    }
  });

  test("leaves the choice to OTEL_TRACES_SAMPLER when it is set", () => {
    assert.equal(
      createSampler({ OTEL_TRACES_SAMPLER: "always_on" }),
      undefined,
    );
  });

  test("follows a local parent, as spans inside one request should", () => {
    const sampler = createSampler({ OTEL_TRACES_SAMPLER_ARG: "0" });
    assert.ok(sampler);
    const localParent = trace.setSpanContext(context.active(), {
      traceId: HIGH_TRACE_ID,
      spanId: "3333333333333333",
      traceFlags: TraceFlags.SAMPLED,
      isRemote: false,
    });
    assert.equal(
      sampler.shouldSample(
        localParent,
        HIGH_TRACE_ID,
        "GET",
        SpanKind.CLIENT,
        {},
        [],
      ).decision,
      SamplingDecision.RECORD_AND_SAMPLED,
    );
  });
});

describe("samplingRatio", () => {
  test("defaults to 1 and clamps to [0, 1]", () => {
    assert.equal(samplingRatio({}), 1);
    assert.equal(samplingRatio({ OTEL_TRACES_SAMPLER_ARG: "abc" }), 1);
    assert.equal(samplingRatio({ OTEL_TRACES_SAMPLER_ARG: "2" }), 1);
    assert.equal(samplingRatio({ OTEL_TRACES_SAMPLER_ARG: "-1" }), 0);
    assert.equal(samplingRatio({ OTEL_TRACES_SAMPLER_ARG: "0.25" }), 0.25);
  });
});
