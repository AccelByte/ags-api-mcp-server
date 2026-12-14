// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

// Loaded with `node --import` ahead of the app: ESM modules can only be patched
// if the import hook is registered before they are first imported.

import { ClientRequest } from "node:http";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

import {
  isTracingEnabled,
  onTracingShutdown,
  outgoingUrlWithoutQuery,
} from "./tracing.js";

const ATTR_URL_FULL = "url.full";

// config.ts loads .env later; OTEL_* set there must count here too.
dotenv.config({
  path: path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../.env",
  ),
  quiet: true,
});

if (isTracingEnabled(process.env)) {
  // Traces only for now: metrics and logs stay off unless asked for explicitly.
  process.env.OTEL_METRICS_EXPORTER ??= "none";
  process.env.OTEL_LOGS_EXPORTER ??= "none";

  const { createAddHookMessageChannel } = await import("import-in-the-middle");
  const { registerOptions, waitForAllMessagesAcknowledged } =
    createAddHookMessageChannel();
  register("import-in-the-middle/hook.mjs", import.meta.url, registerOptions);

  const [
    { NodeSDK },
    { W3CTraceContextPropagator },
    { HttpInstrumentation },
    { ExpressInstrumentation, ExpressLayerType },
    { PinoInstrumentation },
    { createSampler },
    { name, version },
  ] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/core"),
    import("@opentelemetry/instrumentation-http"),
    import("@opentelemetry/instrumentation-express"),
    import("@opentelemetry/instrumentation-pino"),
    import("./sampler.js"),
    import("./version.js"),
  ]);

  const resourceAttributes = process.env.OTEL_RESOURCE_ATTRIBUTES;
  if (!resourceAttributes?.includes("service.version=")) {
    process.env.OTEL_RESOURCE_ATTRIBUTES = [
      resourceAttributes,
      `service.version=${version}`,
    ]
      .filter(Boolean)
      .join(",");
  }

  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || name,
    // No baggage: callers of a public endpoint must not be able to push
    // arbitrary key-values onward to AGS services.
    textMapPropagator: new W3CTraceContextPropagator(),
    sampler: createSampler(process.env),
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => req.url === "/health",
        // Startup work (spec loading, JWKS prewarm) is not part of any request.
        requireParentforOutgoingSpans: true,
        requestHook: (span, request) => {
          if (request instanceof ClientRequest) {
            // AGS query strings can carry user identifiers such as emails.
            span.setAttribute(ATTR_URL_FULL, outgoingUrlWithoutQuery(request));
          }
        },
      }),
      new ExpressInstrumentation({
        ignoreLayersType: [ExpressLayerType.MIDDLEWARE],
      }),
      // Correlation only: logs keep going to stderr, not to the collector.
      new PinoInstrumentation({ disableLogSending: true }),
    ],
  });
  sdk.start();
  onTracingShutdown(() => sdk.shutdown());
  await waitForAllMessagesAcknowledged();
}
