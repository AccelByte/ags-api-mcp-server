// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

type Env = Record<string, string | undefined>;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

/**
 * Tracing starts only when there is somewhere to send spans, so a local or
 * self-hosted install without a collector never attempts an export.
 */
export function isTracingEnabled(env: Env): boolean {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return false;

  const exporter = env.OTEL_TRACES_EXPORTER?.trim().toLowerCase();
  if (exporter === "none") return false;

  return (
    isSet(env.OTEL_EXPORTER_OTLP_ENDPOINT) ||
    isSet(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) ||
    (exporter !== undefined && exporter !== "")
  );
}

type OutgoingRequest = { protocol: string; host: string; path: string };

export function outgoingUrlWithoutQuery(request: OutgoingRequest): string {
  const queryStart = request.path.indexOf("?");
  const path =
    queryStart === -1 ? request.path : request.path.slice(0, queryStart);
  return `${request.protocol}//${request.host}${path}`;
}

let shutdownHook: (() => Promise<void>) | undefined;

export function onTracingShutdown(hook: () => Promise<void>): void {
  shutdownHook = hook;
}

const SHUTDOWN_TIMEOUT_MS = 5000;

/** Flushes pending spans; never rejects and never blocks longer than the timeout. */
export async function shutdownTracing(): Promise<void> {
  if (!shutdownHook) return;
  const hook = shutdownHook;
  shutdownHook = undefined;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    hook().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
}
