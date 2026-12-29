// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * MCP v2 API Tools: search-apis, describe-apis, run-apis
 *
 * Ported from src/tools/openapi-tools.ts with V2 design changes.
 * See docs/V2_ARCHITECTURE.md for architectural rationale and V1 comparison.
 *
 * Key V2 differences from V1:
 * - Stateless auth: tokens via ctx.http?.authInfo.token, no server-side sessions
 * - Zod schemas for input/output validation (replaces inline JSON Schema)
 * - Structured MCP responses (content + structuredContent)
 * - Configurable max limits for search results and request timeouts
 * - User consent via MCP elicitation for write operations (POST/PUT/PATCH/DELETE)
 * - OpenApiTools instance caching (specs don't change at runtime)
 *
 * KNOWN ISSUE: Some LLM agents (Auto agent, Composer 1) incorrectly serialize
 * nested objects as "[object Object]" in the `body` parameter. Use Claude
 * Opus 4.5 or Sonnet 4.5 which handle this correctly.
 */

import {
  McpServer,
  ProtocolErrorCode,
  ProtocolError,
} from "@modelcontextprotocol/server";
import { AxiosHeaders } from "axios";
import { z } from "zod";

import { Config } from "../../config.js";
import {
  type AllowResult,
  type AllowSource,
  elicitAllow,
} from "../elicitations.js";
import { OpenApiTools } from "../../../tools/openapi-tools.js";
import {
  type ApprovalOutcome,
  type OperationRef,
  recordUsage,
} from "../usage-log.js";

const HTTP_METHODS = [
  "GET",
  "PUT",
  "POST",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
  "TRACE",
] as const;

// #region Schemas

const ParameterSummarySchema = z.object({
  name: z.string(),
  in: z.string(),
  required: z.boolean(),
  description: z.string().optional(),
  schema: z.unknown().optional(),
  example: z.unknown().optional(),
  deprecated: z.boolean().optional(),
});

const RequestBodyContentSummarySchema = z.object({
  contentType: z.string(),
  schema: z.unknown().optional(),
  example: z.unknown().optional(),
});

const RequestBodySummarySchema = z.object({
  description: z.string().optional(),
  required: z.boolean().optional(),
  contents: z.array(RequestBodyContentSummarySchema),
});

const ResponseContentSummarySchema = z.object({
  contentType: z.string(),
  schema: z.unknown().optional(),
  example: z.unknown().optional(),
});

const ResponseSummarySchema = z.object({
  status: z.string(),
  description: z.string().optional(),
  contents: z.array(ResponseContentSummarySchema),
});

const ApiOperationBaseSchema = z.object({
  apiId: z.string(),
  spec: z.string(),
  specTitle: z.string().optional(),
  specVersion: z.string().optional(),
  basePath: z.string().optional(),
  path: z.string(),
  method: z.enum(HTTP_METHODS),
  summary: z.string().optional(),
  description: z.string().optional(),
  operationId: z.string().optional(),
  tags: z.array(z.string()),
  servers: z.array(z.string()),
});

const ApiOperationIdentifierSchema = z.object({
  apiId: z
    .string()
    .optional()
    .describe(
      "Identifier returned by the search-apis tool (format: spec:METHOD:/path).",
    ),
  spec: z
    .string()
    .optional()
    .describe("Spec identifier (required when apiId is not provided)"),
  method: z
    .string()
    .optional()
    .describe("HTTP method (required when apiId is not provided)"),
  path: z
    .string()
    .optional()
    .describe("Path template (required when apiId is not provided)."),
});

// Search work grows with the number of words in the query, and it runs on
// Node's single thread, so nothing else is answered while it runs: an
// unbounded query could block every other request. Real queries are a few
// words.
const MAX_SEARCH_QUERY_LENGTH = 500;

function createSearchApisInputSchema(config: Config) {
  return z.object({
    query: z
      .string()
      .max(MAX_SEARCH_QUERY_LENGTH)
      .optional()
      .describe(
        `Text search query to match against API operations (searches in paths, summaries, descriptions, and operation IDs). Case-insensitive. At most ${MAX_SEARCH_QUERY_LENGTH} characters.`,
      ),
    limit: z
      .number()
      .min(1)
      .max(config.openapi.maxSearchLimit)
      .optional()
      .describe(
        `Maximum number of results to return (default: ${config.openapi.searchLimit}, max: ${config.openapi.maxSearchLimit}).`,
      ),
    method: z
      .enum(HTTP_METHODS)
      .optional()
      .describe(
        `Filter by HTTP method (e.g., 'GET', 'POST', 'PUT', 'DELETE', 'PATCH').`,
      ),
    tag: z
      .string()
      .optional()
      .describe(
        "Filter by OpenAPI tag to find operations with a specific tag.",
      ),
    spec: z
      .string()
      .optional()
      .describe(
        "Filter by specification name to search only within a specific OpenAPI specification.",
      ),
  });
}

const SearchApisResultSchema = ApiOperationBaseSchema.extend({
  parameterCount: z.number(),
  hasRequestBody: z.boolean(),
  score: z.number(),
});

const SearchApisOutputSchema = z.object({
  totalOperations: z.number(),
  matched: z.number(),
  returned: z.number(),
  results: z.array(SearchApisResultSchema),
  availableSpecs: z.array(
    z.object({
      spec: z.string(),
      title: z.string().optional(),
      version: z.string().optional(),
      servers: z.array(z.string()),
    }),
  ),
});

const DescribeApisInputSchema = ApiOperationIdentifierSchema;

const DescribeApisOutputSchema = ApiOperationBaseSchema.extend({
  parameters: z.array(ParameterSummarySchema),
  requestBody: RequestBodySummarySchema.optional(),
  responses: z.array(ResponseSummarySchema),
});

function createRunApisInputSchema(config: Config) {
  return ApiOperationIdentifierSchema.extend({
    pathParams: z
      .record(z.string(), z.union([z.string(), z.number()]))
      .optional()
      .describe("Values for templated path parameters (key/value pairs)."),
    query: z
      .record(
        z.string(),
        z.union([
          z.string(),
          z.number(),
          z.array(z.union([z.string(), z.number()])),
        ]),
      )
      .optional()
      .describe("Query string parameters to append to the request URL."),
    headers: z
      .record(z.string(), z.string())
      .optional()
      .describe("Additional HTTP headers to include with the request."),
    body: z
      .union([
        z.string(),
        z.number(),
        z.boolean(),
        z.array(z.unknown()),
        z.record(z.string(), z.unknown()),
      ])
      .optional()
      .describe(
        "Request payload for methods that support a body. Provide JSON-compatible data (string, number, boolean, array, object) or a raw string.",
      ),
    useAccessToken: z
      .boolean()
      .optional()
      .describe("Use access token from the user context."),
    timeoutMs: z
      .number()
      .min(1)
      .max(config.openapi.maxRunTimeoutMs)
      .default(config.openapi.runTimeoutMs)
      .describe(
        `Timeout in milliseconds (default: ${config.openapi.runTimeoutMs}, max: ${config.openapi.maxRunTimeoutMs}).`,
      ),
    allow: z
      .boolean()
      .optional()
      .describe(
        "Whether the user allows this API request. NEVER set this parameter without asking the user first. If not provided, the user will be prompted for consent via MCP elicitation when required.",
      ),
  });
}

const RunApisOutputSchema = z.object({
  request: z
    .object({
      method: z.string(),
      url: z.string(),
      headers: z.record(z.string(), z.string()),
      body: z.unknown().optional(),
    })
    .optional(),
  response: z
    .object({
      status: z.number().optional(),
      statusText: z.string().optional(),
      headers: z
        .record(z.string(), z.union([z.string(), z.array(z.string())]))
        .optional(),
      data: z.unknown().optional(),
      durationMs: z.number().optional(),
    })
    .optional(),
  error: z
    .object({
      message: z.string().optional(),
      code: z.string().optional(),
      status: z.number().optional(),
      headers: z
        .record(z.string(), z.union([z.string(), z.array(z.string())]))
        .optional(),
      data: z.unknown().optional(),
      durationMs: z.number().optional(),
    })
    .optional(),
});

// #endregion Schemas

const APPROVAL_OUTCOMES: Record<AllowResult["status"], ApprovalOutcome> = {
  ask: "asked",
  allowed: "allowed",
  refused: "refused",
  unsupported: "unsupported",
};

// zod 4's z.record accepts only plain objects, and axios returns headers as an
// AxiosHeaders instance.
function withPlainHeaders(result: object): object {
  const plain = (part: unknown) =>
    part &&
    typeof part === "object" &&
    "headers" in part &&
    part.headers instanceof AxiosHeaders
      ? { ...part, headers: part.headers.toJSON() }
      : part;
  const { response, error } = result as { response?: unknown; error?: unknown };
  return {
    ...result,
    ...(response !== undefined && { response: plain(response) }),
    ...(error !== undefined && { error: plain(error) }),
  };
}

/**
 * Registers API tools on the MCP server.
 * @param mcpServer MCP server instance
 * @param config Effective config (may be per-request)
 * @param openApiTools Shared OpenAPI transport/service instance
 * @param defaultNamespace If provided, used as the default for pathParams.namespace in run-apis
 */
async function setupApiTools(
  mcpServer: McpServer,
  config: Config,
  openApiTools: OpenApiTools,
  defaultNamespace?: string,
) {
  // Create schemas with config values
  const SearchApisInputSchema = createSearchApisInputSchema(config);
  const RunApisInputSchema = createRunApisInputSchema(config);

  // For the usage log: the operation the arguments resolve to, never the
  // arguments themselves, since a path as sent can carry player data.
  const operationRef = (
    apiId?: string,
    spec?: string,
    method?: string,
    path?: string,
  ): OperationRef => {
    const operationId = openApiTools.operationIdFor({
      apiId,
      spec,
      method,
      path,
    });
    return { operationFound: operationId !== undefined, operationId };
  };

  mcpServer.registerTool(
    "search-apis",
    {
      description:
        "Search across OpenAPI operations loaded from the configured specifications directory.",
      inputSchema: SearchApisInputSchema.shape,
      outputSchema: SearchApisOutputSchema.shape,
    },
    async ({ query, limit, method, tag, spec }) => {
      // Inputs only: results are deterministic for a given server version, so
      // they can be recomputed offline.
      recordUsage({ search: { query, limit, method, tag, spec } });
      const rawResult = await openApiTools.searchApis({
        query,
        limit,
        method,
        tag,
        spec,
      });
      const validatedResult = SearchApisOutputSchema.safeParse(rawResult);

      if (!validatedResult.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Search result validation failed: ${validatedResult.error.message}`,
        );
      }

      return {
        content: [{ type: "text", text: JSON.stringify(validatedResult.data) }],
        structuredContent: validatedResult.data,
      };
    },
  );

  mcpServer.registerTool(
    "describe-apis",
    {
      description:
        "Return detailed information about a specific API operation.",
      inputSchema: DescribeApisInputSchema.shape,
      outputSchema: DescribeApisOutputSchema.shape,
    },
    async ({ apiId, spec, method, path }) => {
      recordUsage({ describe: operationRef(apiId, spec, method, path) });
      const rawResult = await openApiTools.describeApi({
        apiId,
        spec,
        method,
        path,
      });
      const validatedResult = DescribeApisOutputSchema.safeParse(rawResult);

      if (!validatedResult.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Describe API result validation failed: ${validatedResult.error.message}`,
        );
      }
      return {
        content: [{ type: "text", text: JSON.stringify(validatedResult.data) }],
        structuredContent: validatedResult.data,
      };
    },
  );

  mcpServer.registerTool(
    "run-apis",
    {
      description:
        "Execute an API request against the target endpoint using details from the OpenAPI specification.",
      inputSchema: RunApisInputSchema.shape,
      outputSchema: RunApisOutputSchema.shape,
    },
    async (
      {
        apiId,
        spec,
        method,
        path,
        pathParams = {},
        query,
        headers,
        body,
        useAccessToken,
        timeoutMs,
        allow,
      },
      ctx,
    ) => {
      // The resolved operation only: the arguments, `pathParams`, `query`,
      // `headers` and `body` stay out of logs.
      const operation = operationRef(apiId, spec, method, path);
      let approval: ApprovalOutcome | undefined;
      let approvalSource: AllowSource | undefined;
      recordUsage({ run: operation });

      // The method that will be sent, not the `method` argument: with an
      // `apiId` the two can differ, and a write must not pass as a GET.
      let resolvedMethod =
        openApiTools.operationMethod({ apiId, spec, method, path }) ?? method;
      if (!resolvedMethod && apiId) {
        // Extract method from apiId format: "spec:METHOD:/path"
        const [, methodFromApiId] = apiId.split(":");
        if (methodFromApiId) {
          resolvedMethod = methodFromApiId;
        }
      }

      // Only require consent for API calls with side effects (write operations)
      // Read-only operations (GET, HEAD, OPTIONS, TRACE) can proceed without consent
      const methodsRequiringConsent = ["POST", "PUT", "PATCH", "DELETE"];
      const requiresConsent =
        resolvedMethod &&
        methodsRequiringConsent.includes(resolvedMethod.toUpperCase());

      // Read-only mode: refuse before eliciting, so the user is never asked to
      // approve a request that cannot run.
      if (
        resolvedMethod &&
        resolvedMethod.toUpperCase() !== "GET" &&
        !config.openapi.includeWriteRequests
      ) {
        const result = RunApisOutputSchema.parse({
          error: {
            message: `This server is in read-only mode (MCP_READ_ONLY=true): ${resolvedMethod.toUpperCase()} requests are disabled.`,
          },
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      }

      // If pathParams.namespace is not set, use defaultNamespace from the URL
      const effectivePathParams = { ...pathParams };
      if (!effectivePathParams.namespace && defaultNamespace) {
        effectivePathParams.namespace = defaultNamespace;
      }

      if (requiresConsent && resolvedMethod) {
        const methodUpper = resolvedMethod.toUpperCase();
        const target = openApiTools.requestTarget({
          apiId,
          spec,
          method,
          path,
          pathParams: effectivePathParams,
        });
        const answer = elicitAllow(mcpServer, ctx, allow, {
          message: `Allow ${target ?? `this ${methodUpper} API request`}?`,
          refused: `User did not allow this ${methodUpper} API request.`,
        });

        approval = APPROVAL_OUTCOMES[answer.status];
        approvalSource = "source" in answer ? answer.source : undefined;
        recordUsage({ run: { ...operation, approval, approvalSource } });
        if (answer.status === "ask") return answer.result;
        if (answer.status === "refused" || answer.status === "unsupported") {
          const result = RunApisOutputSchema.parse({
            error: {
              message: answer.error,
            },
          });
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }
      }

      const shouldUseToken = useAccessToken !== false;
      const token = shouldUseToken ? ctx.http?.authInfo?.token : undefined;

      const rawResult = await openApiTools.runApi(
        {
          apiId,
          spec,
          method,
          path,
          pathParams: effectivePathParams,
          query,
          headers,
          body,
          useAccessToken: shouldUseToken,
          timeoutMs,
        },
        undefined,
        token,
      );
      const validatedResult = RunApisOutputSchema.safeParse(
        withPlainHeaders(rawResult),
      );

      if (!validatedResult.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Run API result validation failed: ${validatedResult.error.message}`,
        );
      }
      const { response, error } = validatedResult.data;
      recordUsage({
        run: {
          ...operation,
          approval,
          approvalSource,
          status: response?.status ?? error?.status,
          // Only when AGS sent nothing back, e.g. a timeout; an HTTP error
          // status is already in `status`.
          errorCode: error?.status === undefined ? error?.code : undefined,
          durationMs: response?.durationMs ?? error?.durationMs,
        },
      });
      return {
        content: [{ type: "text", text: JSON.stringify(validatedResult.data) }],
        structuredContent: validatedResult.data,
      };
    },
  );
}

export default setupApiTools;
