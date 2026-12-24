// Copyright (c) 2025 AccelByte Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";

/**
 * Where a decision came from: the model's `allow` argument, or the answer
 * the client returned to the prompt.
 */
type AllowSource = "argument" | "prompt";

type AllowResult =
  | { status: "allowed"; source: AllowSource }
  | { status: "refused"; source: AllowSource; error: string }
  /** The client cannot ask the user, so nothing was asked. */
  | { status: "unsupported"; error: string }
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
  messages: { message: string; refused: string },
): AllowResult {
  const decide = (allowed: boolean, source: AllowSource): AllowResult =>
    allowed
      ? { status: "allowed", source }
      : { status: "refused", source, error: messages.refused };
  if (allow !== undefined) return decide(allow, "argument");

  const answer = inputResponse(ctx.mcpReq.inputResponses, ALLOW);
  if (answer.kind === "elicit") {
    return decide(answer.action === "accept", "prompt");
  }

  if (!server.server.getClientCapabilities()?.elicitation) {
    return {
      status: "unsupported",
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
            // No fields: the client's own accept and decline are the answer.
            properties: {},
          },
        }),
      },
    }),
  };
}

export { type AllowResult, type AllowSource, elicitAllow };
