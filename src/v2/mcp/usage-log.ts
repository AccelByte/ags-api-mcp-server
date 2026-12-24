// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-request MCP usage record, logged as the `mcp` field of the
 * "Request completed" line (see `express.ts`).
 *
 * It answers questions the HTTP fields cannot: which protocol revision and
 * client sent the request, which JSON-RPC method and tool it was, whether the
 * tool call itself failed (a failing tool still answers HTTP 200), and what
 * the core tools were asked. `routes.ts` opens the record once the request is authenticated;
 * the tools/call wrapper and the core tool handlers add to it.
 *
 * Never put tokens, results, or the arguments that name an operation or fill
 * it in (`apiId`, `spec`, `method`, `path`, `pathParams`, `query`, `headers`,
 * `body`) in it: a path as sent can carry player IDs or emails. `describe` and
 * `run` record only the operation the arguments resolve to. The `search-apis`
 * inputs are the one exception, logged as sent because they are what search
 * improvements need, so a query can still carry an identifier.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import {
  getUiCapability,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { ClientCapabilities } from "@modelcontextprotocol/server";

import type { AllowSource } from "./elicitations.js";

/**
 * Whether the MCP tool call itself worked, not what an API it called answered:
 * a `run-apis` call that gets a 404 or 500 from AGS has reported that result
 * successfully, so it is `ok`, and the API's answer is `run.status`.
 * `tool_error` is any error result, including an error the tool threw, which
 * the SDK turns into a result. `protocol_error` is a call the SDK rejects, such
 * as an unknown tool, logged with `toolName: "unknown"`.
 */
export type ToolOutcome = "ok" | "tool_error" | "protocol_error";

/**
 * How a write's approval went. `asked`: the call returned a question for the
 * user and the client retries with the answer, so an approved write on a
 * 2026-07-28 client logs an `asked` call, then an `allowed` one. `unsupported`:
 * the client cannot ask the user, so the call was refused.
 */
export type ApprovalOutcome = "asked" | "allowed" | "refused" | "unsupported";

export interface UsageRecord {
  serverVersion?: string;
  protocolVersion?: string;
  clientName?: string;
  clientVersion?: string;
  rpcMethod?: string;
  /** Unset when the request does not declare the client's capabilities. */
  supportsUi?: boolean;
  toolName?: string;
  toolOutcome?: ToolOutcome;
  /** The prompt a `prompts/get` request asked for. */
  promptName?: string;
  /** The resource a `resources/read` request asked for. */
  resourceUri?: string;
  search?: {
    query?: string;
    limit?: number;
    method?: string;
    tag?: string;
    spec?: string;
  };
  describe?: OperationRef;
  run?: OperationRef & {
    approval?: ApprovalOutcome;
    /**
     * How an `allowed` or `refused` write was decided: `argument` when the
     * model passed `allow`, so no prompt was shown; `prompt` when the decision
     * came back through the client's prompt. A client that cannot show a
     * prompt (every 2025-era client) always logs `argument`, since the server
     * tells the model to ask the user in chat instead, so `argument` alone
     * does not mean a prompt was skipped.
     */
    approvalSource?: AllowSource;
    /** The upstream HTTP status. */
    status?: number;
    /** The request error's code when AGS sent no response, e.g. `ECONNABORTED`. */
    errorCode?: string;
    durationMs?: number;
  };
  /**
   * Original lengths of strings cut to MAX_LOGGED_STRING, keyed by field path
   * (`search.query`). Absent when nothing was cut.
   */
  truncated?: Record<string, number>;
}

/**
 * The operation a call resolved to, never the arguments that named it: a path
 * as sent can carry player IDs or emails.
 */
export interface OperationRef {
  operationFound: boolean;
  /** The spec's `spec:METHOD:/path` id, when the arguments name a real operation. */
  operationId?: string;
}

/**
 * Most of the record is client-controlled text with no length limit short of
 * the 10 MB body cap. One oversized value would make the whole access-log line
 * too long for the log pipeline, losing its status and IP too. Real values are
 * a few dozen characters; a cut value keeps its first characters and its
 * original length in `truncated`, so oversized input stays visible.
 */
export const MAX_LOGGED_STRING = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Capped = { value: unknown; cuts: Record<string, number> };

/** `value` with every string in it capped, and the original length of each cut. */
function capped(value: unknown, path: string): Capped {
  if (typeof value === "string" && value.length > MAX_LOGGED_STRING) {
    return {
      value: value.slice(0, MAX_LOGGED_STRING),
      cuts: { [path]: value.length },
    };
  }
  if (!isRecord(value)) return { value, cuts: {} };
  const entries = Object.entries(value).map(
    ([key, child]) =>
      [key, capped(child, path ? `${path}.${key}` : key)] as const,
  );
  return {
    value: Object.fromEntries(entries.map(([key, c]) => [key, c.value])),
    cuts: Object.assign({}, ...entries.map(([, c]) => c.cuts)),
  };
}

/** `fields` capped, with any cuts merged into the record's `truncated`. */
function cappedFields(
  record: UsageRecord,
  fields: Partial<UsageRecord>,
): Partial<UsageRecord> {
  const { value, cuts } = capped(fields, "");
  if (Object.keys(cuts).length === 0) return value as Partial<UsageRecord>;
  return {
    ...(value as Partial<UsageRecord>),
    truncated: { ...record.truncated, ...cuts },
  };
}

/** A new record from `fields`, with the same caps `recordUsage` applies. */
export function createUsageRecord(fields: UsageRecord): UsageRecord {
  return cappedFields({}, fields);
}

const usageStorage = new AsyncLocalStorage<UsageRecord>();

export function runWithUsageRecord<T>(
  record: UsageRecord,
  callback: () => T,
): T {
  return usageStorage.run(record, callback);
}

/** Adds fields to the current request's record; a no-op outside one. */
export function recordUsage(fields: Partial<UsageRecord>): void {
  const record = usageStorage.getStore();
  if (!record) return;
  // A legacy JSON-RPC batch can run several tool calls in one request, and
  // their fields would overwrite each other on the one line. A batch records
  // only its method.
  if (record.rpcMethod === "batch") return;
  Object.assign(record, cappedFields(record, fields));
}

// Wire names fixed by the MCP spec (revision 2026-07-28).
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES_META_KEY =
  "io.modelcontextprotocol/clientCapabilities";

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The request-level fields: JSON-RPC method, protocol revision and whether the
 * client declared MCP Apps support. Read from the body and headers before the
 * SDK handler sees the request; anything absent stays unset.
 */
export function requestUsageFields(
  body: unknown,
  headers: Record<string, string | string[] | undefined>,
): Pick<
  UsageRecord,
  "rpcMethod" | "protocolVersion" | "supportsUi" | "promptName" | "resourceUri"
> {
  if (Array.isArray(body)) return { rpcMethod: "batch" };
  if (!isRecord(body)) return {};

  const params = isRecord(body.params) ? body.params : undefined;
  // `_meta` is the wire name fixed by the MCP spec.
  // eslint-disable-next-line no-underscore-dangle
  const meta = isRecord(params?._meta) ? params._meta : undefined;
  const isInitialize = body.method === "initialize";

  // 2026-07-28 carries the revision in `_meta` on every request. 2025-era
  // clients send it in `params` on initialize and in the MCP-Protocol-Version
  // header afterwards (2025-03-26 clients send no header at all).
  const protocolVersion =
    asString(meta?.[PROTOCOL_VERSION_META_KEY]) ??
    (isInitialize ? asString(params?.protocolVersion) : undefined) ??
    headerValue(headers["mcp-protocol-version"]);

  // Capabilities arrive on every 2026-07-28 request, but only on initialize
  // for 2025-era clients. Supported means the client can render this server's
  // MCP Apps resources, the same check the ext-apps docs make.
  const capabilities =
    meta?.[CLIENT_CAPABILITIES_META_KEY] ??
    (isInitialize ? params?.capabilities : undefined);
  const supportsUi = isRecord(capabilities)
    ? getUiCapability(capabilities as ClientCapabilities)?.mimeTypes?.includes(
        RESOURCE_MIME_TYPE,
      ) === true
    : undefined;

  return {
    rpcMethod: asString(body.method),
    protocolVersion,
    supportsUi,
    ...(body.method === "prompts/get" && {
      promptName: asString(params?.name),
    }),
    ...(body.method === "resources/read" && {
      resourceUri: asString(params?.uri),
    }),
  };
}
