import fs from "fs";
import path from "path";
import { resolve4, resolve6 } from "node:dns/promises";
import { context, propagation, trace } from "@opentelemetry/api";
import axios, { AxiosError, AxiosRequestConfig, Method } from "axios";
import { parse as parseYaml } from "yaml";
import { UserContext } from "../mcp-server.js";
import { logger } from "../logger.js";
import { version } from "../v2/version.js";
import {
  contextVersionFor,
  getRequestProvenance,
  normalizeProvenanceValue,
  recordContextVersion,
} from "../v2/mcp/provenance.js";
import {
  PRIVATE_IPV4_PATTERNS,
  PRIVATE_OTHER_PATTERNS,
  isPrivateIPv4,
} from "../v2/ssrf-guard.js";

// Deliberately shorter than the package name: "ags-api-mcp" is this
// component's short name everywhere else, and "-server" earns nothing in a
// log line. Package, registry, and MCP `serverInfo` identity are unchanged.
const USER_AGENT_PRODUCT = "ags-api-mcp";
// Mirrors the facade's aggregate cap on X-Ab-AFS-Metadata; over it, the facade
// rejects the whole submission rather than the header.
const MAX_PROVENANCE_HEADER_BYTES = 1024;

type HttpMethod =
  | "GET"
  | "PUT"
  | "POST"
  | "DELETE"
  | "PATCH"
  | "HEAD"
  | "OPTIONS"
  | "TRACE";

interface ParameterSummary {
  name: string;
  in: string;
  required: boolean;
  description?: string;
  schema?: any;
  example?: any;
  deprecated?: boolean;
}

interface RequestBodyContentSummary {
  contentType: string;
  schema?: any;
  example?: any;
}

interface RequestBodySummary {
  description?: string;
  required?: boolean;
  contents: RequestBodyContentSummary[];
}

interface ResponseContentSummary {
  contentType: string;
  schema?: any;
  example?: any;
}

interface ResponseSummary {
  status: string;
  description?: string;
  contents: ResponseContentSummary[];
}

interface ApiOperation {
  id: string;
  specName: string;
  specTitle?: string;
  specVersion?: string;
  method: HttpMethod;
  path: string;
  basePath?: string;
  summary?: string;
  description?: string;
  operationId?: string;
  tags: string[];
  servers: string[];
  parameters: ParameterSummary[];
  requestBody?: RequestBodySummary;
  responses: ResponseSummary[];
  searchText: string;
  document: Record<string, any>;
}

interface SpecMetadata {
  name: string;
  baseName: string;
  title?: string;
  version?: string;
  description?: string;
  servers: string[];
  basePath?: string;
  filePath: string;
  document: Record<string, any>;
}

interface SearchApisArgs {
  query?: string;
  limit?: number;
  method?: string;
  tag?: string;
  spec?: string;
}

interface DescribeApiArgs {
  apiId?: string;
  spec?: string;
  method?: string;
  path?: string;
}

interface RunApiArgs {
  apiId?: string;
  spec?: string;
  method?: string;
  path?: string;
  pathParams?: Record<string, string | number>;
  query?: Record<string, string | number | Array<string | number>>;
  headers?: Record<string, string>;
  body?: any;
  useAccessToken?: boolean;
  timeoutMs?: number;
}

interface OpenApiToolsOptions {
  specsDir: string;
  defaultSearchLimit?: number;
  maxSearchLimit?: number;
  defaultRunTimeoutMs?: number;
  maxRunTimeoutMs?: number;
  defaultServerUrl?: string;
  includeWriteRequests?: boolean;
  loadSpecs?: boolean;
}

const HTTP_METHODS: HttpMethod[] = [
  "GET",
  "PUT",
  "POST",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
  "TRACE",
];

export class OpenApiTools {
  private readonly operationsById = new Map<string, ApiOperation>();
  private readonly operations: ApiOperation[] = [];
  private readonly specs = new Map<string, SpecMetadata>();
  private readonly specLookup = new Map<string, string>();
  private readonly options: {
    specsDir: string;
    defaultSearchLimit: number;
    maxSearchLimit: number;
    defaultRunTimeoutMs: number;
    maxRunTimeoutMs: number;
    defaultServerUrl?: string;
    includeWriteRequests: boolean;
    loadSpecs: boolean;
  };

  constructor(options: OpenApiToolsOptions) {
    this.options = {
      specsDir: options.specsDir,
      defaultSearchLimit: options.defaultSearchLimit ?? 10,
      maxSearchLimit: options.maxSearchLimit ?? 50,
      defaultRunTimeoutMs: options.defaultRunTimeoutMs ?? 15_000,
      maxRunTimeoutMs: options.maxRunTimeoutMs ?? 60_000,
      defaultServerUrl: options.defaultServerUrl
        ? this.normalizeServerUrl(options.defaultServerUrl)
        : undefined,
      includeWriteRequests: options.includeWriteRequests ?? true,
      loadSpecs: options.loadSpecs ?? true,
    };

    // Only load specs synchronously if loadSpecs is true (default)
    // If false, caller should call loadSpecsAsync() manually
    if (this.options.loadSpecs) {
      this.loadSpecs();
    }
  }

  /**
   * True when write operations were excluded at load time (V2
   * `MCP_READ_ONLY=true`, or the legacy `INCLUDE_WRITE_REQUESTS=false`): only
   * GET operations are indexed, so any other method can never resolve.
   */
  get readOnly(): boolean {
    return !this.options.includeWriteRequests;
  }

  /**
   * A view of these tools that targets another server. It shares the loaded
   * specs and leaves this instance unchanged, so it is cheap enough to create
   * per request.
   */
  withDefaultServerUrl(serverUrl: string): OpenApiTools {
    return Object.create(this, {
      options: {
        value: {
          ...this.options,
          defaultServerUrl: this.normalizeServerUrl(serverUrl),
        },
      },
    }) as OpenApiTools;
  }

  async searchApis(args: SearchApisArgs = {}): Promise<object> {
    if (this.operations.length === 0) {
      throw new Error(
        "No OpenAPI specifications were loaded. Ensure the specs directory is configured correctly.",
      );
    }

    const query = (args.query || "").trim().toLowerCase();
    const limit = Math.min(
      Math.max(args.limit ?? this.options.defaultSearchLimit, 1),
      this.options.maxSearchLimit,
    );
    const methodFilter = args.method
      ? this.normalizeMethod(args.method)
      : undefined;
    const specFilter = args.spec ? this.resolveSpecName(args.spec) : undefined;
    const tagFilter = args.tag ? args.tag.toLowerCase() : undefined;

    const queryTerms = query ? query.split(/\s+/).filter(Boolean) : [];

    const scored = this.operations
      .filter((operation) => {
        if (methodFilter && operation.method !== methodFilter) {
          return false;
        }
        if (specFilter && operation.specName !== specFilter) {
          return false;
        }
        if (
          tagFilter &&
          !operation.tags.some((tag) => tag.toLowerCase() === tagFilter)
        ) {
          return false;
        }
        return true;
      })
      .map((operation) => ({
        operation,
        score: this.computeSearchScore(operation, queryTerms),
      }))
      .filter(({ score }) => queryTerms.length === 0 || score > 0);

    const matches = scored.sort((a, b) => b.score - a.score);
    const limited = matches.slice(0, limit);

    return {
      totalOperations: this.operations.length,
      matched: matches.length,
      returned: limited.length,
      results: limited.map(({ operation, score }) => ({
        apiId: operation.id,
        spec: operation.specName,
        specTitle: operation.specTitle,
        specVersion: operation.specVersion,
        method: operation.method,
        path: operation.path,
        summary: operation.summary,
        description: operation.description,
        tags: operation.tags,
        operationId: operation.operationId,
        servers: this.effectiveServers(operation.servers),
        parameterCount: operation.parameters.length,
        hasRequestBody: Boolean(operation.requestBody),
        score,
      })),
      availableSpecs: Array.from(this.specs.values()).map((spec) => ({
        spec: spec.name,
        title: spec.title,
        version: spec.version,
        servers: this.effectiveServers(spec.servers),
      })),
    };
  }

  async describeApi(args: DescribeApiArgs = {}): Promise<object> {
    const operation = this.findOperation(args);
    // Spec, method and path template: bounded, and free of tenant identifiers.
    trace.getActiveSpan()?.setAttribute("ags.operation.id", operation.id);

    return {
      apiId: operation.id,
      spec: operation.specName,
      specTitle: operation.specTitle,
      specVersion: operation.specVersion,
      method: operation.method,
      path: operation.path,
      basePath: operation.basePath,
      summary: operation.summary,
      description: operation.description,
      operationId: operation.operationId,
      tags: operation.tags,
      servers: this.effectiveServers(operation.servers),
      parameters: operation.parameters,
      requestBody: operation.requestBody,
      responses: operation.responses,
    };
  }

  async runApi(
    args: RunApiArgs = {},
    userContext?: UserContext,
    accessToken?: string,
  ): Promise<object> {
    const operation = this.findOperation(args);
    trace.getActiveSpan()?.setAttribute("ags.operation.id", operation.id);

    logger.debug(
      {
        tool: "run-apis",
        operationId: operation.id,
        availableServers: operation.servers,
        defaultServerUrl: this.options.defaultServerUrl,
        hasAccessToken: Boolean(userContext?.accessToken),
        accessTokenSource: accessToken
          ? "parameter"
          : userContext?.accessToken
            ? "userContext"
            : "none",
      },
      "Preparing to execute run-apis operation",
    );

    if (!operation.servers.length && !this.options.defaultServerUrl) {
      throw new Error(
        `No server URL available for ${operation.id}. Configure AB_BASE_URL or ensure the OpenAPI spec defines servers.`,
      );
    }

    let url: URL;
    try {
      url = this.operationUrl(operation, args.pathParams);
    } catch (error) {
      logger.error(
        {
          tool: "run-apis",
          operationId: operation.id,
          message: "Failed to resolve path template",
          pathTemplate: operation.path,
          pathParams: args.pathParams,
          error: error instanceof Error ? error.message : error,
        },
        "run-apis path resolution failure",
      );
      throw error;
    }

    this.validateQueryParameters(operation, args.query);
    this.validateRequestBody(operation, args.body);

    await this.assertNotPrivateUrl(url);

    if (args.query) {
      const params = new URLSearchParams(url.search);
      for (const [key, value] of Object.entries(args.query)) {
        if (Array.isArray(value)) {
          value.forEach((item) => params.append(key, String(item)));
        } else if (value !== undefined && value !== null) {
          params.set(key, String(value));
        }
      }
      url.search = params.toString();
      logger.debug(
        {
          tool: "run-apis",
          operationId: operation.id,
          query: args.query,
          encodedQuery: url.search,
        },
        "run-apis applied query parameters",
      );
    }

    const headers: Record<string, string> = {};
    if (args.headers) {
      for (const [key, value] of Object.entries(args.headers)) {
        if (value !== undefined) {
          headers[key] = value;
        }
      }
    }

    // Caller-supplied AFS provenance never leaves this server, on any request
    // and on any transport. The facade must not receive a playbook or context
    // version a caller asserted for itself.
    this.removeHeader(headers, "x-ab-afs-metadata");

    // With tracing on, the HTTP instrumentation stamps this server's own trace
    // context on the AGS call; a caller's copy would be a second traceparent.
    // With it off, the caller's is the only link to AGS and is kept.
    if (this.injectsTraceContext()) {
      this.removeHeader(headers, "traceparent");
      this.removeHeader(headers, "tracestate");
    }

    // V2 request provenance is carried by AsyncLocalStorage for the lifetime of
    // this HTTP request only. It is never stored on the shared OpenAPI client.
    const provenance = getRequestProvenance();
    if (provenance) {
      this.removeHeader(headers, "user-agent");
      // A caller/model cannot impersonate the MCP server or its client.
      headers["User-Agent"] = provenance.userAgent;

      // The context version sent is the one this session observed when it
      // fetched this namespace's catalog, not a value the model can assert.
      const namespace = args.pathParams?.namespace;
      const contextVersion = contextVersionFor(namespace);

      if (this.isAfsQuerySubmit(operation)) {
        // Every value is re-normalized here, at the one point where bytes
        // actually leave for the facade. The facade rejects the whole
        // submission with 400 on an over-cap or malformed value, so anything
        // that does not normalize is dropped and the query still runs.
        const members = [
          ...this.provenanceMember("playbook", provenance.playbookVersion),
          ...this.provenanceMember("context", contextVersion),
        ];
        const metadata = members.join(", ");
        if (
          members.length > 0 &&
          Buffer.byteLength(metadata, "utf8") <= MAX_PROVENANCE_HEADER_BYTES
        ) {
          headers["X-Ab-AFS-Metadata"] = metadata;
        }
      }
    } else if (!this.hasHeader(headers, "user-agent")) {
      // Legacy V1 behavior remains unchanged when no V2 request context exists.
      headers["User-Agent"] = `${USER_AGENT_PRODUCT}/${version}`;
    }

    if (
      args.useAccessToken === true &&
      !this.hasHeader(headers, "authorization")
    ) {
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      } else if (userContext?.accessToken) {
        headers["Authorization"] = `Bearer ${userContext.accessToken}`;
      }
    }

    const method = operation.method as Method;
    const timeoutMs =
      args.timeoutMs && args.timeoutMs > 0
        ? Math.min(args.timeoutMs, this.options.maxRunTimeoutMs)
        : this.options.defaultRunTimeoutMs;
    const config: AxiosRequestConfig = {
      method,
      url: url.toString(),
      headers,
      timeout: timeoutMs,
      validateStatus: () => true,
    };

    if (
      args.body !== undefined &&
      !["GET", "HEAD"].includes(operation.method)
    ) {
      if (
        typeof args.body === "object" &&
        !Buffer.isBuffer(args.body) &&
        !this.hasHeader(headers, "content-type")
      ) {
        let contentType: string | undefined;
        if (
          operation.requestBody?.contents &&
          operation.requestBody.contents.length > 0
        ) {
          // Prefer application/json if available, otherwise use the first content-type
          const jsonContent = operation.requestBody.contents.find(
            (content) => content.contentType === "application/json",
          );
          contentType = jsonContent
            ? jsonContent.contentType
            : operation.requestBody.contents[0].contentType;
        } else {
          // Fallback to application/json if no spec information available
          contentType = "application/json";
        }
        if (contentType) {
          headers["Content-Type"] = contentType;
        }
      }

      config.data = args.body;
    }

    const startedAt = Date.now();
    logger.debug(
      {
        tool: "run-apis",
        operationId: operation.id,
        request: {
          method: operation.method,
          url: url.toString(),
          headers: this.sanitizeHeaders(headers),
          body: this.sanitizeBody(args.body ?? null),
        },
      },
      "Executing API request via run-apis tool",
    );

    try {
      const response = await axios(config);
      const durationMs = Date.now() - startedAt;

      // The facade stamps the merged analytics catalog it served. Remembering
      // it here is what lets a later submit on this session say which catalog
      // revision the model actually read.
      if (this.isAfsSpec(operation.specName)) {
        recordContextVersion(
          args.pathParams?.namespace,
          response.headers?.["x-context-version"],
        );
      }
      logger.debug(
        {
          tool: "run-apis",
          operationId: operation.id,
          response: {
            status: response.status,
            statusText: response.statusText,
            headers: this.sanitizeHeaders(response.headers),
            data: this.sanitizeBody(response.data),
            durationMs,
          },
        },
        "run-apis request completed",
      );
      return {
        request: {
          method: operation.method,
          url: url.toString(),
          headers: this.sanitizeHeaders(headers),
          body: args.body ?? null,
        },
        response: {
          status: response.status,
          statusText: response.statusText,
          headers: this.sanitizeHeaders(response.headers),
          data: response.data,
          durationMs,
        },
      };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      logger.error(
        {
          tool: "run-apis",
          operationId: operation.id,
          errorType: error?.constructor?.name || typeof error,
          errorMessage: error instanceof Error ? error.message : String(error),
          errorStack: error instanceof Error ? error.stack : undefined,
          durationMs,
        },
        "run-apis caught error in try-catch block",
      );

      if (axios.isAxiosError(error)) {
        const axiosError = error as AxiosError;
        logger.error(
          {
            tool: "run-apis",
            operationId: operation.id,
            error: {
              message: axiosError.message,
              code: axiosError.code,
              status: axiosError.response?.status,
              headers: this.sanitizeHeaders(axiosError.response?.headers ?? {}),
              data: this.sanitizeBody(axiosError.response?.data),
              durationMs,
            },
          },
          "run-apis request failed (Axios error)",
        );
        return {
          request: {
            method: operation.method,
            url: url.toString(),
            headers: this.sanitizeHeaders(headers),
            body: args.body ?? null,
          },
          error: {
            message: axiosError.message,
            code: axiosError.code,
            status: axiosError.response?.status,
            headers: axiosError.response
              ? this.sanitizeHeaders(axiosError.response.headers)
              : undefined,
            data: axiosError.response?.data,
            durationMs,
          },
        };
      }

      logger.error(
        {
          tool: "run-apis",
          operationId: operation.id,
          error: error instanceof Error ? error.message : error,
          errorStack: error instanceof Error ? error.stack : undefined,
        },
        "run-apis request failed with non-Axios error - rethrowing",
      );
      throw error;
    }
  }

  private loadSpecs(): void {
    // specsDir is already an absolute path from config, no need to resolve again
    const specsPath = this.options.specsDir;

    if (!fs.existsSync(specsPath)) {
      logger.warn(
        { specsPath },
        "OpenAPI specs directory not found. Skipping OpenAPI tool registration.",
      );
      return;
    }

    const entries = fs.readdirSync(specsPath, { withFileTypes: true });
    let loadedSpecs = 0;
    const operationsPerSpec: Record<string, number> = {};
    const deprecatedOperationsPerSpec: Record<string, number> = {};
    let totalDeprecatedOperations = 0;

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (![".yaml", ".yml", ".json"].includes(ext)) {
        continue;
      }

      const filePath = path.join(specsPath, entry.name);
      try {
        const raw = fs.readFileSync(filePath, "utf-8");
        const document = ext === ".json" ? JSON.parse(raw) : parseYaml(raw);
        if (!document || typeof document !== "object") {
          logger.warn(
            { filePath },
            "Skipping OpenAPI spec because parsed document is empty.",
          );
          continue;
        }
        const { operationCount, skippedDeprecated } = this.registerSpec(
          entry.name,
          filePath,
          document as Record<string, any>,
        );
        operationsPerSpec[filePath] = operationCount;
        if (skippedDeprecated > 0) {
          deprecatedOperationsPerSpec[filePath] = skippedDeprecated;
          totalDeprecatedOperations += skippedDeprecated;
        }
        loadedSpecs += 1;
      } catch (error) {
        logger.error(
          { filePath, error },
          "Failed to parse OpenAPI specification",
        );
      }
    }

    logger.info(
      { specsPath, loadedSpecs, operations: this.operations.length },
      "OpenAPI specifications processed",
    );
    if (loadedSpecs > 0) {
      logger.info(
        { operationsPerSpec },
        "OpenAPI operations loaded per specification",
      );
      if (totalDeprecatedOperations > 0) {
        logger.info(
          { deprecatedOperationsPerSpec, totalDeprecatedOperations },
          "Deprecated OpenAPI operations skipped",
        );
      }
    }
  }

  /**
   * Async variant of loadSpecs() that uses fs.promises for non-blocking I/O.
   * Use this when you need to load specs asynchronously (e.g., in V2 MCP server).
   *
   * To use this method:
   * 1. Create OpenApiTools instance with loadSpecs: false
   * 2. Call await loadSpecsAsync() manually
   *
   * Example:
   *   const tools = new OpenApiTools({ specsDir: "./specs", loadSpecs: false });
   *   await tools.loadSpecsAsync();
   */
  async loadSpecsAsync(): Promise<void> {
    // specsDir is already an absolute path from config, no need to resolve again
    const specsPath = this.options.specsDir;

    try {
      await fs.promises.access(specsPath);
    } catch {
      logger.warn(
        { specsPath },
        "OpenAPI specs directory not found. Skipping OpenAPI tool registration.",
      );
      return;
    }

    const entries = await fs.promises.readdir(specsPath, {
      withFileTypes: true,
    });
    let loadedSpecs = 0;
    const operationsPerSpec: Record<string, number> = {};
    const deprecatedOperationsPerSpec: Record<string, number> = {};
    let totalDeprecatedOperations = 0;

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (![".yaml", ".yml", ".json"].includes(ext)) {
        continue;
      }

      const filePath = path.join(specsPath, entry.name);
      try {
        const raw = await fs.promises.readFile(filePath, "utf-8");
        const document = ext === ".json" ? JSON.parse(raw) : parseYaml(raw);
        if (!document || typeof document !== "object") {
          logger.warn(
            { filePath },
            "Skipping OpenAPI spec because parsed document is empty.",
          );
          continue;
        }
        const { operationCount, skippedDeprecated } = this.registerSpec(
          entry.name,
          filePath,
          document as Record<string, any>,
        );
        operationsPerSpec[filePath] = operationCount;
        if (skippedDeprecated > 0) {
          deprecatedOperationsPerSpec[filePath] = skippedDeprecated;
          totalDeprecatedOperations += skippedDeprecated;
        }
        loadedSpecs += 1;
      } catch (error) {
        logger.error(
          { filePath, error },
          "Failed to parse OpenAPI specification",
        );
      }
    }

    logger.info(
      { specsPath, loadedSpecs, operations: this.operations.length },
      "OpenAPI specifications processed",
    );
    if (loadedSpecs > 0) {
      logger.info(
        { operationsPerSpec },
        "OpenAPI operations loaded per specification",
      );
      if (totalDeprecatedOperations > 0) {
        logger.info(
          { deprecatedOperationsPerSpec, totalDeprecatedOperations },
          "Deprecated OpenAPI operations skipped",
        );
      }
    }
  }

  private registerSpec(
    fileName: string,
    filePath: string,
    document: Record<string, any>,
  ): { operationCount: number; skippedDeprecated: number } {
    const baseName = path.parse(fileName).name;
    const title =
      typeof document?.info?.title === "string"
        ? document.info.title
        : undefined;
    const version =
      typeof document?.info?.version === "string"
        ? document.info.version
        : undefined;
    const description =
      typeof document?.info?.description === "string"
        ? document.info.description
        : undefined;
    const specName = this.slugify(
      title || baseName || `spec-${this.specs.size + 1}`,
    );
    const rawServers = [
      ...this.extractServers(document),
      ...this.extractSwagger2Servers(document),
    ];
    const specServers = this.ensureServers(rawServers);
    const basePath = this.extractBasePath(document);

    if (rawServers.length === 0 && this.options.defaultServerUrl) {
      logger.info(
        {
          specName,
          filePath,
          defaultServerUrl: this.options.defaultServerUrl,
        },
        "OpenAPI document lacks server definitions; using configured default server URL",
      );
    } else if (specServers.length === 0) {
      logger.warn(
        {
          specName,
          filePath,
        },
        "No servers defined in OpenAPI document and no default server configured; run-apis will require serverUrl input",
      );
    }

    // Warn at load time if spec contains private/internal server URLs
    for (const serverUrl of specServers) {
      try {
        const parsed = new URL(serverUrl);
        const effectiveHostname =
          this.extractIPv4FromMappedIPv6(parsed.hostname) ?? parsed.hostname;
        const isPrivate =
          PRIVATE_IPV4_PATTERNS.some((p) => p.test(effectiveHostname)) ||
          PRIVATE_OTHER_PATTERNS.some((p) => p.test(parsed.hostname));
        if (isPrivate) {
          logger.warn(
            { specName, filePath, serverUrl },
            "OpenAPI spec contains private/internal server URL (will be blocked at runtime by SSRF protection)",
          );
        }
      } catch {
        // Invalid URL — skip validation, will fail at runtime
      }
    }

    const metadata: SpecMetadata = {
      name: specName,
      baseName,
      title,
      version,
      description,
      servers: specServers,
      basePath,
      filePath,
      document,
    };

    this.specs.set(specName, metadata);
    this.specLookup.set(specName.toLowerCase(), specName);
    this.specLookup.set(baseName.toLowerCase(), specName);
    if (title) {
      this.specLookup.set(title.toLowerCase(), specName);
    }

    const paths = document.paths ?? {};
    let operationCount = 0;
    let skippedDeprecated = 0;
    for (const [pathKey, pathItem] of Object.entries(paths)) {
      if (!pathItem || typeof pathItem !== "object") {
        continue;
      }

      const pathParameters = Array.isArray((pathItem as any).parameters)
        ? (pathItem as any).parameters
        : [];
      const pathServers = this.extractServers(pathItem);

      for (const method of HTTP_METHODS) {
        if (!this.options.includeWriteRequests && method !== "GET") {
          continue;
        }
        const lowerMethod = method.toLowerCase();
        const operation = (pathItem as Record<string, any>)[lowerMethod];
        if (!operation || typeof operation !== "object") {
          continue;
        }

        const operationServers = this.extractServers(operation);
        const combinedServers = this.ensureServers([
          ...operationServers,
          ...pathServers,
          ...specServers,
        ]);
        const combinedParameters = this.combineParameters(
          pathParameters,
          operation.parameters,
        );
        const normalizedMethod = method;
        const id = `${specName}:${normalizedMethod}:${pathKey}`;
        if (operation.deprecated) {
          skippedDeprecated += 1;
          continue;
        }
        const operationId = this.buildOperationId(
          basePath,
          operation.operationId,
        );
        const tags = Array.isArray(operation.tags)
          ? (operation.tags as unknown[]).filter(
              (tag): tag is string => typeof tag === "string",
            )
          : [];
        const summary =
          typeof operation.summary === "string" ? operation.summary : undefined;
        const description =
          typeof operation.description === "string"
            ? operation.description
            : undefined;

        const parameters = combinedParameters.map((parameter) =>
          this.summarizeParameter(parameter, document),
        );
        const requestBody = this.extractRequestBody(
          operation.requestBody,
          document,
        );
        const responses = this.extractResponses(operation.responses, document);

        const searchTextParts = [
          summary,
          description,
          pathKey,
          operationId,
          tags.join(" "),
          title,
          specName,
        ];

        const searchText = searchTextParts
          .filter((part): part is string => Boolean(part))
          .join(" ")
          .toLowerCase();

        const apiOperation: ApiOperation = {
          id,
          specName,
          specTitle: title,
          specVersion: version,
          method: normalizedMethod,
          path: pathKey,
          basePath,
          summary,
          description,
          operationId,
          tags,
          servers: combinedServers,
          parameters,
          requestBody,
          responses,
          searchText,
          document,
        };

        this.operationsById.set(id, apiOperation);
        this.operations.push(apiOperation);
        operationCount += 1;
      }
    }
    return { operationCount, skippedDeprecated };
  }

  /**
   * The method `runApi` would send for these arguments, or undefined when they
   * name no loaded operation. `apiId` wins over `method`, as it does there.
   */
  operationMethod(args: RunApiArgs): string | undefined {
    try {
      return this.findOperation(args).method;
    } catch {
      return undefined;
    }
  }

  /**
   * The spec's own id (`spec:METHOD:/path` template) for the operation these
   * arguments name, or undefined when they name none.
   */
  operationIdFor(args: DescribeApiArgs | RunApiArgs): string | undefined {
    try {
      return this.findOperation(args).id;
    } catch {
      return undefined;
    }
  }

  /**
   * The method and URL (without the query string) a `run-apis` call would be
   * sent to, or undefined when the arguments do not name a runnable operation.
   */
  requestTarget(args: RunApiArgs): string | undefined {
    try {
      const operation = this.findOperation(args);
      return `${operation.method} ${this.operationUrl(operation, args.pathParams)}`;
    } catch {
      return undefined;
    }
  }

  private operationUrl(
    operation: ApiOperation,
    pathParams: RunApiArgs["pathParams"],
  ): URL {
    const baseUrl = (
      this.options.defaultServerUrl ||
      operation.servers[0] ||
      ""
    ).replace(/\/$/, "");
    const resolvedPath = this.applyBasePath(
      baseUrl,
      this.buildPath(operation.path, pathParams),
      operation.basePath,
    );

    return new URL(
      baseUrl +
        (resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`),
    );
  }

  private findOperation(args: DescribeApiArgs | RunApiArgs): ApiOperation {
    if (args.apiId) {
      const operation = this.operationsById.get(args.apiId);
      if (!operation) {
        throw new Error(
          `API operation '${args.apiId}' was not found in the loaded OpenAPI specifications.`,
        );
      }
      return operation;
    }

    const specName = args.spec ? this.resolveSpecName(args.spec) : undefined;
    const method = args.method ? this.normalizeMethod(args.method) : undefined;
    const pathValue = args.path;

    if (!specName || !method || !pathValue) {
      throw new Error(
        "Provide either apiId or spec/method/path to reference an API operation.",
      );
    }

    const id = `${specName}:${method}:${pathValue}`;
    const operation = this.operationsById.get(id);
    if (!operation) {
      throw new Error(`API operation '${id}' was not found.`);
    }

    return operation;
  }

  private validateQueryParameters(
    operation: ApiOperation,
    queryParams?: Record<string, any>,
  ): void {
    const requiredQueryParams = operation.parameters.filter(
      (param) => param.in === "query" && param.required === true,
    );

    for (const param of requiredQueryParams) {
      if (!queryParams || !(param.name in queryParams)) {
        throw new Error(
          `Missing required query parameter '${param.name}' for ${operation.method} ${operation.path}`,
        );
      }
    }
  }

  private validateRequestBody(operation: ApiOperation, body?: any): void {
    if (
      operation.requestBody?.required === true &&
      (body === undefined || body === null)
    ) {
      throw new Error(
        `Missing required request body for ${operation.method} ${operation.path}`,
      );
    }

    if (
      body !== undefined &&
      body !== null &&
      operation.requestBody?.contents
    ) {
      for (const content of operation.requestBody.contents) {
        if (content.schema && Array.isArray(content.schema.required)) {
          for (const fieldName of content.schema.required) {
            if (!(fieldName in body)) {
              throw new Error(
                `Missing required field '${fieldName}' in request body for ${operation.method} ${operation.path}`,
              );
            }
          }
        }
      }
    }
  }

  private computeSearchScore(operation: ApiOperation, terms: string[]): number {
    if (terms.length === 0) {
      return 1;
    }

    let score = 0;
    for (const term of terms) {
      if (operation.searchText.includes(term)) {
        score += 3;
      }
      if (operation.method.toLowerCase() === term) {
        score += 5;
      }
      if (operation.path.toLowerCase().includes(term)) {
        score += 4;
      }
      if (operation.tags.some((tag) => tag.toLowerCase() === term)) {
        score += 2;
      }
    }
    return score;
  }

  private normalizeMethod(method: string): HttpMethod {
    const normalized = method.toUpperCase();
    if (!HTTP_METHODS.includes(normalized as HttpMethod)) {
      throw new Error(`Unsupported HTTP method '${method}'.`);
    }
    return normalized as HttpMethod;
  }

  private resolveSpecName(name: string): string {
    const key = name.trim().toLowerCase();
    const resolved = this.specLookup.get(key);
    if (!resolved) {
      throw new Error(
        `Unknown OpenAPI spec identifier '${name}'. Available specs: ${Array.from(this.specs.keys()).join(", ")}`,
      );
    }
    return resolved;
  }

  private extractServers(entity: any): string[] {
    if (
      !entity ||
      typeof entity !== "object" ||
      !Array.isArray(entity.servers)
    ) {
      return [];
    }

    return entity.servers
      .map((server: any) =>
        typeof server?.url === "string" ? server.url : undefined,
      )
      .filter(
        (url: string | undefined): url is string => typeof url === "string",
      );
  }

  private extractSwagger2Servers(document: Record<string, any>): string[] {
    if (!document || typeof document !== "object") {
      return [];
    }

    const host = typeof document.host === "string" ? document.host.trim() : "";
    if (!host) {
      return [];
    }

    const schemes = Array.isArray(document.schemes)
      ? document.schemes.filter(
          (scheme): scheme is string =>
            typeof scheme === "string" && scheme.length > 0,
        )
      : [];

    const basePathRaw =
      typeof document.basePath === "string" ? document.basePath : "";
    const basePath = basePathRaw
      ? basePathRaw.startsWith("/")
        ? basePathRaw
        : `/${basePathRaw}`
      : "";

    const scheme = schemes[0] || "https";
    const urlCandidate = `${scheme}://${host}${basePath}`;

    try {
      // Validate URL
      const parsed = new URL(urlCandidate);
      return [this.normalizeServerUrl(parsed.toString())];
    } catch {
      return [];
    }
  }

  private combineParameters(
    pathParameters: any[],
    operationParameters: any[],
  ): any[] {
    const combined: any[] = [];
    const seen = new Set<string>();

    const process = (parameters?: any[]) => {
      if (!Array.isArray(parameters)) {
        return;
      }
      for (const parameter of parameters) {
        if (!parameter || typeof parameter !== "object") {
          continue;
        }
        const key = `${parameter.in}:${parameter.name}`;
        if (seen.has(key)) {
          const index = combined.findIndex(
            (existing) => `${existing.in}:${existing.name}` === key,
          );
          if (index >= 0) {
            combined[index] = parameter;
          }
        } else {
          combined.push(parameter);
          seen.add(key);
        }
      }
    };

    process(pathParameters);
    process(operationParameters);

    return combined;
  }

  private summarizeParameter(
    parameter: any,
    document: Record<string, any>,
  ): ParameterSummary {
    const resolved = parameter?.$ref
      ? (this.resolveRef(parameter.$ref, document) ?? parameter)
      : parameter;
    const schema = resolved?.schema
      ? this.summarizeSchema(resolved.schema, document)
      : undefined;

    return {
      name: resolved?.name,
      in: resolved?.in,
      required: Boolean(resolved?.required) || resolved?.in === "path",
      description: resolved?.description,
      schema,
      example:
        resolved?.example ??
        resolved?.schema?.example ??
        resolved?.schema?.default,
      deprecated: Boolean(resolved?.deprecated),
    };
  }

  private extractRequestBody(
    requestBody: any,
    document: Record<string, any>,
  ): RequestBodySummary | undefined {
    if (!requestBody) {
      return undefined;
    }

    const resolved = requestBody.$ref
      ? this.resolveRef(requestBody.$ref, document)
      : requestBody;
    if (!resolved) {
      return undefined;
    }

    const contents: RequestBodyContentSummary[] = [];
    const content = resolved.content ?? {};
    for (const [contentType, rawMediaTypeObject] of Object.entries(content)) {
      if (!rawMediaTypeObject || typeof rawMediaTypeObject !== "object") {
        continue;
      }
      const mediaTypeObject = rawMediaTypeObject as Record<string, any>;
      contents.push({
        contentType,
        schema: mediaTypeObject.schema
          ? this.summarizeSchema(mediaTypeObject.schema, document)
          : undefined,
        example: mediaTypeObject.example ?? mediaTypeObject.examples,
      });
    }

    return {
      description: resolved.description,
      required: resolved.required,
      contents,
    };
  }

  private extractResponses(
    responses: any,
    document: Record<string, any>,
  ): ResponseSummary[] {
    if (!responses || typeof responses !== "object") {
      return [];
    }

    const summaries: ResponseSummary[] = [];
    for (const [status, response] of Object.entries(responses)) {
      const resolved = (response as any)?.$ref
        ? this.resolveRef((response as any).$ref, document)
        : response;
      if (!resolved || typeof resolved !== "object") {
        continue;
      }

      const contents: ResponseContentSummary[] = [];
      const content = (resolved as any).content ?? {};
      for (const [contentType, rawMediaTypeObject] of Object.entries(content)) {
        if (!rawMediaTypeObject || typeof rawMediaTypeObject !== "object") {
          continue;
        }
        const mediaTypeObject = rawMediaTypeObject as Record<string, any>;
        contents.push({
          contentType,
          schema: mediaTypeObject.schema
            ? this.summarizeSchema(mediaTypeObject.schema, document)
            : undefined,
          example: mediaTypeObject.example ?? mediaTypeObject.examples,
        });
      }

      summaries.push({
        status,
        description: (resolved as any).description,
        contents,
      });
    }

    return summaries;
  }

  private summarizeSchema(
    schema: any,
    document: Record<string, any>,
    depth = 0,
    seen = new Set<string>(),
  ): any {
    if (!schema || typeof schema !== "object") {
      return undefined;
    }

    if (schema.$ref) {
      const ref: string = schema.$ref;
      if (seen.has(ref)) {
        return { $ref: ref };
      }
      seen.add(ref);
      const resolved = this.resolveRef(ref, document);
      if (!resolved) {
        return { $ref: ref };
      }
      return this.summarizeSchema(resolved, document, depth, seen);
    }

    const summary: Record<string, any> = {};

    const copyKeys = [
      "type",
      "format",
      "description",
      "enum",
      "default",
      "example",
      "pattern",
      "minimum",
      "maximum",
      "minLength",
      "maxLength",
      "minItems",
      "maxItems",
    ];

    for (const key of copyKeys) {
      if (schema[key] !== undefined) {
        summary[key] = schema[key];
      }
    }

    if (schema.type === "object" && schema.properties && depth < 2) {
      summary.properties = Object.fromEntries(
        Object.entries(schema.properties).map(([key, value]) => [
          key,
          this.summarizeSchema(value, document, depth + 1),
        ]),
      );
      if (Array.isArray(schema.required)) {
        summary.required = schema.required;
      }
    }

    if (schema.type === "array" && schema.items && depth < 2) {
      summary.items = this.summarizeSchema(schema.items, document, depth + 1);
    }

    const compositeKeywords = ["oneOf", "anyOf", "allOf"];
    for (const keyword of compositeKeywords) {
      if (Array.isArray(schema[keyword]) && depth < 2) {
        summary[keyword] = schema[keyword].map((item: any) =>
          this.summarizeSchema(item, document, depth + 1),
        );
      }
    }

    return summary;
  }

  private resolveRef(
    ref: string,
    document: Record<string, any>,
  ): any | undefined {
    if (typeof ref !== "string" || !ref.startsWith("#/")) {
      return undefined;
    }

    const pathSegments = ref.replace(/^#\//, "").split("/");
    let current: any = document;
    for (const segment of pathSegments) {
      if (!current || typeof current !== "object") {
        return undefined;
      }
      current = current[segment];
    }
    return current;
  }

  private buildPath(
    template: string,
    params?: Record<string, string | number>,
  ): string {
    if (!params) {
      return template;
    }

    return template.replace(/\{([^}]+)\}/g, (match, group) => {
      const key = String(group);
      if (!(key in params)) {
        throw new Error(
          `Missing path parameter '${key}' for URL template ${template}`,
        );
      }
      return encodeURIComponent(String(params[key]));
    });
  }

  private applyBasePath(
    baseUrl: string,
    path: string,
    basePath?: string,
  ): string {
    if (!basePath) {
      return path;
    }

    const normalizedBasePath = this.normalizeBasePath(basePath);
    if (!normalizedBasePath) {
      return path;
    }

    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    if (
      normalizedPath === normalizedBasePath ||
      normalizedPath.startsWith(`${normalizedBasePath}/`)
    ) {
      return path;
    }

    try {
      const parsed = new URL(baseUrl);
      const baseUrlPath = parsed.pathname.replace(/\/+$/, "");
      if (
        baseUrlPath &&
        (baseUrlPath === normalizedBasePath ||
          baseUrlPath.endsWith(normalizedBasePath))
      ) {
        return path;
      }
    } catch (error) {
      logger.debug(
        { baseUrl, error },
        "Unable to parse baseUrl when applying basePath; assuming basePath is missing",
      );
    }

    return this.joinPaths(normalizedBasePath, path);
  }

  private extractBasePath(document: Record<string, any>): string | undefined {
    if (!document || typeof document !== "object") {
      return undefined;
    }

    const rawBasePath =
      typeof (document as any).basePath === "string"
        ? (document as any).basePath.trim()
        : "";
    if (!rawBasePath) {
      return undefined;
    }

    return this.normalizeBasePath(rawBasePath);
  }

  private normalizeBasePath(basePath: string): string {
    if (!basePath) {
      return "";
    }
    const prefixed = basePath.startsWith("/") ? basePath : `/${basePath}`;
    const normalized = prefixed.replace(/\/+$/, "");
    return normalized || "/";
  }

  private joinPaths(...parts: string[]): string {
    const cleaned = parts
      .filter(
        (part): part is string => typeof part === "string" && part.length > 0,
      )
      .map((part) => part.replace(/^\/+|\/+$/g, ""))
      .filter((part) => part.length > 0);

    if (cleaned.length === 0) {
      return "/";
    }

    return `/${cleaned.join("/")}`.replace(/\/+$/, "").replace(/\/+/g, "/");
  }

  private buildOperationId(
    basePath: string | undefined,
    operationId: any,
  ): string | undefined {
    if (typeof operationId !== "string" || operationId.length === 0) {
      return undefined;
    }

    if (!basePath || basePath === "/" || basePath.trim().length === 0) {
      return operationId;
    }

    const normalizedBasePath = this.normalizeBasePath(basePath);
    const sanitizedBasePath =
      normalizedBasePath === "/"
        ? ""
        : normalizedBasePath.replace(/^\//, "").replace(/\//g, "_");

    if (!sanitizedBasePath) {
      return operationId;
    }

    return `${sanitizedBasePath}_${operationId}`;
  }

  private slugify(value: string): string {
    return value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/-{2,}/g, "-");
  }

  private unique(values: string[]): string[] {
    return Array.from(
      new Set(
        values.filter(
          (value): value is string =>
            typeof value === "string" && value.length > 0,
        ),
      ),
    );
  }

  private hasHeader(headers: Record<string, string>, name: string): boolean {
    const target = name.toLowerCase();
    return Object.keys(headers).some((key) => key.toLowerCase() === target);
  }

  /**
   * Whether a spec is the AFS facade. Spec names are slugified from the
   * document title (`athena-facade-poc`), so match through the `afs` alias
   * rather than comparing the raw name.
   */
  private isAfsSpec(specName: string): boolean {
    return this.specLookup.get("afs") === specName;
  }

  /**
   * AFS endpoints that execute SQL and therefore produce a corpus entry.
   * `pinned-queries/{id}/refresh` re-runs a pinned query's SQL, so it needs
   * the same attribution as a fresh submit; `queries/estimate` does not
   * execute and is deliberately excluded.
   */
  private isAfsQuerySubmit(operation: {
    specName: string;
    method: string;
    path: string;
  }): boolean {
    return (
      this.isAfsSpec(operation.specName) &&
      operation.method === "POST" &&
      /\/(?:queries|pinned-queries\/\{[^}]+\}\/refresh)$/.test(operation.path)
    );
  }

  /** One metadata member, or nothing at all when the value cannot be sent. */
  private provenanceMember(key: string, value: unknown): string[] {
    const normalized = normalizeProvenanceValue(value);
    return normalized ? [`${key}="${normalized}"`] : [];
  }

  private removeHeader(headers: Record<string, string>, name: string): void {
    const target = name.toLowerCase();
    Object.keys(headers).forEach((key) => {
      if (key.toLowerCase() === target) delete headers[key];
    });
  }

  private static readonly SENSITIVE_HEADERS = new Set([
    "authorization",
    "cookie",
    "set-cookie",
  ]);

  private sanitizeHeaders(headers: Record<string, any>): Record<string, any> {
    const sanitized: Record<string, any> = {};
    for (const [key, value] of Object.entries(headers)) {
      sanitized[key] = OpenApiTools.SENSITIVE_HEADERS.has(key.toLowerCase())
        ? "***REDACTED***"
        : value;
    }
    return sanitized;
  }

  private static readonly SENSITIVE_FIELD_PATTERN =
    /token|secret|password|credential|api[_-]?key/i;

  // Deep-redacts any object/array field whose key looks credential-shaped, so
  // logging any request/response body stays safe regardless of which spec or
  // operation produced it (e.g. specs whose success schema returns a bearer
  // token, like BrokerTokenResult).
  private sanitizeBody(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (depth > 10) {
      // Fail closed: past the recursion cap we can no longer verify there's
      // no credential-shaped field buried inside, so drop the subtree rather
      // than let it through unredacted.
      return "***REDACTED (max depth exceeded)***";
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.sanitizeBody(item, depth + 1));
    }
    const sanitized: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      sanitized[key] = OpenApiTools.SENSITIVE_FIELD_PATTERN.test(key)
        ? "***REDACTED***"
        : this.sanitizeBody(val, depth + 1);
    }
    return sanitized;
  }

  private ensureServers(servers: string[]): string[] {
    const normalized = servers
      .filter(
        (server): server is string =>
          typeof server === "string" && server.length > 0,
      )
      .map((server) => this.normalizeServerUrl(server));
    return this.unique(normalized);
  }

  /**
   * Resolved on read, never stored on the operation: the loaded specs are
   * shared by tenants with different default server URLs.
   */
  private effectiveServers(servers: string[]): string[] {
    return servers.length === 0 && this.options.defaultServerUrl
      ? [this.options.defaultServerUrl]
      : servers;
  }

  /**
   * Defense-in-depth: block requests targeting private/internal IP ranges.
   * Prevents SSRF even if OpenAPI specs or config contain internal addresses.
   *
   * SSRF patterns are defined in src/v2/ssrf-guard.ts (single source of truth)
   * and shared with JWKS discovery in middleware.ts.
   *
   * This method also performs DNS resolution to mitigate DNS rebinding
   * attacks. On resolution failure, requests are blocked (fail-closed).
   *
   * Note: The URL constructor normalises IPv4-mapped IPv6 addresses
   * (e.g. `::ffff:127.0.0.1`) into hex form (`::ffff:7f00:1`).
   * We extract the embedded IPv4 address so the IPv4 patterns still match.
   */
  private injectsTraceContext(): boolean {
    const probe: Record<string, string> = {};
    propagation.inject(context.active(), probe);
    return probe.traceparent !== undefined;
  }

  private async assertNotPrivateUrl(url: URL): Promise<void> {
    const hostname = url.hostname;

    // If hostname is an IPv4-mapped IPv6 address in hex form produced by URL,
    // extract the mapped IPv4 so the IPv4 patterns below can match it.
    const effectiveHostname =
      this.extractIPv4FromMappedIPv6(hostname) ?? hostname;

    for (const pattern of PRIVATE_IPV4_PATTERNS) {
      if (pattern.test(effectiveHostname)) {
        logger.warn(
          { event: "ssrf_blocked", url: url.toString(), hostname },
          "Blocked request to private/internal IP address",
        );
        throw new Error(
          `Request blocked by SSRF protection: '${hostname}' is a private/internal address. ` +
            `Public internet-accessible URLs are required. Verify your AB_BASE_URL and OpenAPI server definitions.`,
        );
      }
    }

    for (const pattern of PRIVATE_OTHER_PATTERNS) {
      if (pattern.test(hostname)) {
        logger.warn(
          { event: "ssrf_blocked", url: url.toString(), hostname },
          "Blocked request to private/internal IP address",
        );
        throw new Error(
          `Request blocked by SSRF protection: '${hostname}' is a private/internal address. ` +
            `Public internet-accessible URLs are required. Verify your AB_BASE_URL and OpenAPI server definitions.`,
        );
      }
    }

    // DNS rebinding mitigation: resolve the hostname and verify all
    // resolved addresses are public.  This prevents an attacker from
    // returning a public IP during hostname validation and a private IP
    // during the actual HTTP request.
    const isIP =
      /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.startsWith("[");
    if (!isIP) {
      let dnsTimeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        const DNS_TIMEOUT_MS = 5_000;
        const dnsPromise = Promise.all([
          resolve4(hostname).catch(() => [] as string[]),
          resolve6(hostname).catch(() => [] as string[]),
        ]);
        const timeoutPromise = new Promise<never>((_, reject) => {
          dnsTimeoutId = setTimeout(
            () =>
              reject(
                new Error(`DNS resolution timeout after ${DNS_TIMEOUT_MS}ms`),
              ),
            DNS_TIMEOUT_MS,
          );
        });
        const [v4Addrs, v6Addrs] = await Promise.race([
          dnsPromise,
          timeoutPromise,
        ]);
        clearTimeout(dnsTimeoutId);

        for (const addr of v4Addrs) {
          if (isPrivateIPv4(addr)) {
            logger.warn(
              {
                event: "ssrf_blocked",
                url: url.toString(),
                hostname,
                resolvedIp: addr,
              },
              "DNS resolves to private IP address",
            );
            throw new Error(
              `Request blocked by SSRF protection: '${hostname}' resolves to private address ${addr}. ` +
                `Public internet-accessible URLs are required. Verify your AB_BASE_URL and OpenAPI server definitions.`,
            );
          }
        }

        for (const addr of v6Addrs) {
          // Wrap in brackets for pattern matching (URL-style)
          const bracketed = `[${addr}]`;
          const mapped = this.extractIPv4FromMappedIPv6(bracketed);
          if (mapped && isPrivateIPv4(mapped)) {
            logger.warn(
              {
                event: "ssrf_blocked",
                url: url.toString(),
                hostname,
                resolvedIp: addr,
              },
              "DNS resolves to private IPv4-mapped IPv6 address",
            );
            throw new Error(
              `Request blocked by SSRF protection: '${hostname}' resolves to private address ${addr}. ` +
                `Public internet-accessible URLs are required. Verify your AB_BASE_URL and OpenAPI server definitions.`,
            );
          }
          for (const pattern of PRIVATE_OTHER_PATTERNS) {
            if (pattern.test(bracketed)) {
              logger.warn(
                {
                  event: "ssrf_blocked",
                  url: url.toString(),
                  hostname,
                  resolvedIp: addr,
                },
                "DNS resolves to private IPv6 address",
              );
              throw new Error(
                `Request blocked by SSRF protection: '${hostname}' resolves to private address ${addr}. ` +
                  `Public internet-accessible URLs are required. Verify your AB_BASE_URL and OpenAPI server definitions.`,
              );
            }
          }
        }
      } catch (err) {
        clearTimeout(dnsTimeoutId);
        // Re-throw SSRF errors (DNS resolving to private addresses)
        if (err instanceof Error && err.message.includes("SSRF protection")) {
          throw err;
        }
        // DNS timeout or resolution failure — fail closed to prevent bypass.
        // An attacker who can influence resolver latency could exploit a
        // fail-open path to reach internal addresses via DNS rebinding.
        logger.warn(
          {
            event: "ssrf_blocked",
            hostname,
            error: err instanceof Error ? err.message : err,
          },
          "DNS resolution failed during SSRF check — blocking request (fail-closed)",
        );
        throw new Error(
          `Request blocked by SSRF protection: DNS resolution failed for '${hostname}'. ` +
            `Unable to verify the target is not a private/internal address.`,
        );
      }
    }
  }

  /**
   * Extracts the embedded IPv4 address from an IPv4-mapped IPv6 hostname.
   * The URL constructor normalises `::ffff:a.b.c.d` into hex form
   * `[::ffff:XXYY:ZZWW]`, so we convert the two hex groups back to
   * dotted-decimal.  Returns `null` if the hostname is not an IPv4-mapped
   * IPv6 address.
   */
  private extractIPv4FromMappedIPv6(hostname: string): string | null {
    // Match hex-form: [::ffff:HHHH:HHHH]  (Node.js URL normalised form)
    const hexMatch = hostname.match(
      /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i,
    );
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }

    // Defensive: match dotted-decimal form [::ffff:A.B.C.D] in case the URL
    // parser does not normalise to hex (not expected in Node.js, but provides
    // defense-in-depth against runtime/parser changes).
    const dotMatch = hostname.match(
      /^\[::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\]$/i,
    );
    if (dotMatch) {
      return dotMatch[1];
    }

    return null;
  }

  private normalizeServerUrl(url: string): string {
    if (!url) {
      return url;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return url.replace(/\/+$/, "");
    }
    if (parsed.search || parsed.hash) {
      logger.warn(
        { url },
        "Server URL contains a query string or fragment which will be stripped during normalization",
      );
    }
    const pathname =
      parsed.pathname && parsed.pathname !== "/"
        ? parsed.pathname.replace(/\/+$/, "")
        : "";
    const normalized = `${parsed.protocol}//${parsed.host}${pathname}`;
    return normalized.replace(/\/+$/, "");
  }
}
