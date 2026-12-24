// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import cookieParser from "cookie-parser";
import cors from "cors";
import express, { Express } from "express";
import rateLimit, { type Options } from "express-rate-limit";
import helmet from "helmet";
import { Server } from "http";
import log from "./logger.js";
import securityLog from "./security-logger.js";
import { shutdownTracing } from "./tracing.js";

function create(): Express {
  const app = express();

  // Trust proxy headers so req.ip reflects the real client IP when behind
  // a reverse proxy (e.g. Docker, Kubernetes ingress). Configurable via
  // TRUST_PROXY env var (e.g. "1", "loopback", "uniquelocal", CIDR).
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy) {
    if (trustProxy === "true" || trustProxy === "*") {
      log.error(
        { trustProxy },
        "TRUST_PROXY is set to an unsafe value that trusts all proxies, enabling IP spoofing. " +
          'Use specific values like "1", "loopback", or a CIDR range instead.',
      );
      process.exit(1);
    }
    const numeric = parseInt(trustProxy, 10);
    app.set("trust proxy", Number.isNaN(numeric) ? trustProxy : numeric);
  }

  // Security headers via helmet (includes HSTS, X-Frame-Options, etc.)
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
        },
      },
    }),
  );

  // CORS: Allow all origins by default. Configure via cors() options for production.
  // AFT-215 bridge: Mcp-Session-Id must be readable by browser clients so they
  // can echo it back and keep their provenance tuple attached across requests.
  // Revert to `cors({})` when the session bridge is removed.
  app.use(cors({ exposedHeaders: ["Mcp-Session-Id"] }));

  // Rate limit configuration (configurable via environment variables)
  const rateLimitWindowMs =
    parseInt(process.env.RATE_LIMIT_WINDOW_MINS || "15", 10) * 60 * 1000; // Default: 15 minutes
  const rateLimitMax = parseInt(process.env.RATE_LIMIT_MAX || "1000", 10); // Default: 1000 requests per window (increased for development/testing)
  const rateLimitEnabled = process.env.RATE_LIMIT_ENABLED !== "false"; // Default: enabled

  if (rateLimitEnabled) {
    const rateLimitOptions: Partial<Options> = {
      windowMs: rateLimitWindowMs,
      max: rateLimitMax,
      message: "Too many requests, please try again later.",
      standardHeaders: true,
      legacyHeaders: false,
      // Use default keyGenerator which properly handles IPv6 normalization
      handler: (req, res, _next, options) => {
        securityLog.rateLimitExceeded({ ip: req.ip });
        res.status(options.statusCode).send(options.message);
      },
    };
    app.use(rateLimit(rateLimitOptions));
  }

  app.use(cookieParser());

  // Request logging middleware
  app.use((req, res, next) => {
    const startTime = Date.now();

    const forwardedHost = req.get("X-Forwarded-Host");
    const host = forwardedHost || req.get("Host");
    const hostSource = forwardedHost ? "x-forwarded-host" : "host";

    // Log request
    log.debug(
      {
        method: req.method,
        url: req.url,
        host,
        hostSource,
        headers: {
          "user-agent": req.get("User-Agent"),
          "content-type": req.get("Content-Type"),
          authorization: req.get("Authorization")
            ? "***REDACTED***"
            : undefined,
        },
        ip: req.ip,
      },
      "Incoming request",
    );

    // Log once the response is done. `close` fires whether or not the response
    // was sent in full, so a client that disconnects mid-call, often on the
    // slowest calls, is still logged; `finish` alone would miss it.
    res.on("close", () => {
      const duration = Date.now() - startTime;
      const sent = res.writableFinished;
      log.info(
        {
          method: req.method,
          url: req.url,
          host,
          hostSource,
          // The client left before the response was complete, so whatever
          // statusCode says, it didn't get it. 499 is nginx's "client closed
          // request".
          statusCode: sent ? res.statusCode : 499,
          aborted: sent ? undefined : true,
          duration,
          ip: req.ip,
          // Set by the MCP route on authenticated MCP requests (usage-log.ts).
          mcp: res.locals.mcpUsage,
        },
        "Request completed",
      );
    });

    next();
  });

  // Body parsing with 10mb limit
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: true, limit: "10mb" }));

  // Error handling middleware (must be last)
  // Note: Routes should be registered after calling create() but before starting the server
  // This middleware will catch any errors thrown in route handlers
  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction,
    ) => {
      log.error({ error: err, stack: err.stack }, "Unhandled error occurred");

      // Avoid sending response if headers already sent
      if (res.headersSent) {
        return;
      }

      res.status(500).json({
        error: "Internal server error",
        message:
          process.env.NODE_ENV === "development" ? err.message : undefined,
      });
    },
  );

  return app;
}

function stop(server: Server): void {
  // Graceful shutdown: allow in-flight requests to complete
  server.close((error) => {
    if (error) {
      log.error({ error }, "Error during server shutdown");
      process.exit(1);
    }
    log.info("Server closed successfully");
    shutdownTracing().finally(() => process.exit(0));
  });

  // Force shutdown after timeout if graceful shutdown takes too long
  const shutdownTimeout = setTimeout(() => {
    log.warn("Graceful shutdown timeout exceeded, forcing shutdown");
    process.exit(1);
  }, 10000); // 10 second timeout

  // Clear timeout if shutdown completes normally
  shutdownTimeout.unref();
}

function start(app: Express, port: number): Server {
  // Note: Port validation is handled by Zod schema in config.ts
  const server = app
    .listen(port, (error) => {
      if (error) {
        log.error({ error }, "Failed to start server");
        process.exit(1);
      }
      log.info({ port }, "Server is running");
    })
    .on("error", (error) => {
      log.error({ error }, "Server error");
      process.exit(1);
    })
    .on("close", () => {
      log.info("Server is shutting down...");
      shutdownTracing().finally(() => process.exit(0));
    });

  // Handle graceful shutdown signals
  process.on("SIGINT", async () => {
    log.info("Received SIGINT, shutting down gracefully...");
    stop(server);
  });

  process.on("SIGTERM", async () => {
    log.info("Received SIGTERM, shutting down gracefully...");
    stop(server);
  });

  return server;
}

export { create, start, stop };
