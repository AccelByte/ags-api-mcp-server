// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  ParentBasedSampler,
  type Sampler,
  TraceIdRatioBasedSampler,
} from "@opentelemetry/sdk-trace";

type Env = Record<string, string | undefined>;

export function samplingRatio(env: Env): number {
  const raw = env.OTEL_TRACES_SAMPLER_ARG?.trim();
  if (!raw) return 1;
  const ratio = Number(raw);
  if (!Number.isFinite(ratio)) return 1;
  return Math.min(1, Math.max(0, ratio));
}

/**
 * Same ratio for every request, whatever sampled flag the caller sent: on a
 * public endpoint the flag is caller-controlled, so honouring it would let any
 * client decide how much this server records. Deciding by trace id keeps the
 * choice consistent with upstream services that sample at the same ratio.
 *
 * Returns undefined when OTEL_TRACES_SAMPLER is set, leaving that choice to
 * the operator.
 */
export function createSampler(env: Env): Sampler | undefined {
  if (env.OTEL_TRACES_SAMPLER?.trim()) return undefined;

  const byTraceId = new TraceIdRatioBasedSampler(samplingRatio(env));
  return new ParentBasedSampler({
    root: byTraceId,
    remoteParentSampled: byTraceId,
    remoteParentNotSampled: byTraceId,
  });
}
