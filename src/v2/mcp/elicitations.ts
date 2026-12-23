// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";

type AllowResult =
  | { status: "allowed" }
  | { status: "refused"; error: string }
  /** Return `result` from the tool: the client asks, then retries the call. */
  | { status: "ask"; result: InputRequiredResult };

const ALLOW = "allow";

/**
 * Resolves the user's approval from the `allow` argument, or from the answer a
 * retried call carries, or else asks for it. The question is returned rather
 * than sent: MCP 2026-07-28 has no server-to-client requests.
 */
function elicitAllow(
  server: McpServer,
  ctx: ServerContext,
  allow: boolean | undefined,
  messages: { message: string; description: string; refused: string },
): AllowResult {
  const refused: AllowResult = { status: "refused", error: messages.refused };
  if (allow !== undefined) return allow ? { status: "allowed" } : refused;

  const answer = inputResponse(ctx.mcpReq.inputResponses, ALLOW);
  if (answer.kind === "elicit") {
    return answer.action === "accept" && answer.content?.[ALLOW] === true
      ? { status: "allowed" }
      : refused;
  }

  if (!server.server.getClientCapabilities()?.elicitation) {
    return {
      status: "refused",
      error: `Elicitation is not supported by the MCP client. Please provide the "${ALLOW}" argument by asking the user for it.`,
    };
  }

  return {
    status: "ask",
    result: inputRequired({
      inputRequests: {
        [ALLOW]: inputRequired.elicit({
          message: messages.message,
          requestedSchema: {
            type: "object",
            properties: {
              [ALLOW]: { type: "boolean", description: messages.description },
            },
            required: [ALLOW],
          },
        }),
      },
    }),
  };
}

export { type AllowResult, elicitAllow };
