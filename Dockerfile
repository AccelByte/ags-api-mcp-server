# Build stage
#
# Pin the builder to the native build platform ($BUILDPLATFORM) so the build
# never runs under QEMU emulation. esbuild (invoked by `vite build`) spawns a
# native helper process that crashes under QEMU with "The service was stopped".
# The build output (dist/) and all production deps are pure JS, so artifacts are
# platform-independent and safe to use in the target-platform runtime stage.
FROM --platform=$BUILDPLATFORM node:24-alpine AS builder
WORKDIR /app

# Enable the repo-pinned pnpm version via packageManager in package.json.
RUN corepack enable

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build
RUN pnpm prune --prod

# Runtime stage
FROM public.ecr.aws/c0i0b4n8/accelbyte/base-images/node-24:1.0.4-alpine3.23
WORKDIR /app

RUN apk add --no-cache curl

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/openapi-specs ./openapi-specs

ENV NODE_ENV=production \
    MCP_PORT=3000 \
    MCP_PATH=/mcp

# After the COPYs, so a new commit does not invalidate their layers.
ARG GIT_COMMIT=""
ENV GIT_COMMIT=${GIT_COMMIT}

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=5 \
  CMD curl -sf http://127.0.0.1:3000/health >/dev/null || exit 1

# Use V2 architecture (stateless, HTTP-only)
CMD ["node", "--enable-source-maps", "--import", "./dist/v2/instrumentation.js", "dist/v2/index.js"]
