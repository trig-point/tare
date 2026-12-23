import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AuthEnv, currentPerson } from "../auth/middleware.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { photoGuards } from "../photo/mount.ts";
import {
  foodRequestBytes,
  foodTurnRequest,
  foodTurnResult,
} from "./food-contract.ts";
import { runFoodTurn } from "./food-turn.ts";

export const foodTurnPath = "/api/food/agent/turn";

/** Runs one food chat turn: it proposes rows and logs nothing. */
export function mountFoodTurn(app: Hono<AuthEnv>, deps: OperationDependencies) {
  app.on(
    ["POST"],
    [foodTurnPath],
    ...photoGuards(deps),
    bodyLimit({
      maxSize: foodRequestBytes,
      onError: (context) =>
        context.json({ error: { code: "body_too_large" } }, 413),
    }),
    async (context) => {
      if (!deps.config.agentModel)
        return context.json(
          foodTurnResult.parse({
            status: "no_agent_configured",
            reply: "",
            limit: null,
            rows: [],
          }),
          503,
        );
      const request = foodTurnRequest.safeParse(
        await context.req.json().catch(() => undefined),
      );
      if (!request.success) throw new OperationError(400, "invalid_request");
      const result = await runFoodTurn({
        deps,
        identity: {
          person: currentPerson(context),
          credential: context.get("credential"),
        },
        call: { signal: context.req.raw.signal },
        messages: request.data.messages,
        rows: request.data.rows,
      });
      return context.json(
        foodTurnResult.parse(result),
        result.status === "ok" || result.status === "limit_reached" ? 200 : 503,
      );
    },
  );
}
