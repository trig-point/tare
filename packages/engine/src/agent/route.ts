import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AuthEnv, currentPerson } from "../auth/middleware.ts";
import type { OperationDependencies } from "../operations/registry.ts";
import { OperationError } from "../operations/registry.ts";
import { photoGuards } from "../photo/mount.ts";
import {
  agentRequestBytes,
  agentTurnRequest,
  agentTurnResult,
} from "./contract.ts";
import { runAgentTurn } from "./turn.ts";

export const agentTurnPath = "/api/pantry/groceries/agent/turn";

/** Runs one grocery agent turn for the chat panel; same guards as the photo routes. */
export function mountAgentTurn(
  app: Hono<AuthEnv>,
  deps: OperationDependencies,
) {
  app.on(
    ["POST"],
    [agentTurnPath],
    ...photoGuards(deps, { ownerOnly: true }),
    bodyLimit({
      maxSize: agentRequestBytes,
      onError: (context) =>
        context.json({ error: { code: "body_too_large" } }, 413),
    }),
    async (context) => {
      const request = agentTurnRequest.safeParse(
        await context.req.json().catch(() => undefined),
      );
      if (!request.success) throw new OperationError(400, "invalid_request");
      const person = currentPerson(context);
      const result = await runAgentTurn({
        deps,
        identity: { person, credential: context.get("credential") },
        batchId: request.data.batch_id,
        messages: request.data.messages,
        signal: context.req.raw.signal,
      });
      return context.json(
        agentTurnResult.parse(result),
        result.status === "ok" || result.status === "limit_reached"
          ? 200
          : result.status === "batch_changed"
            ? 409
            : 503,
      );
    },
  );
}
