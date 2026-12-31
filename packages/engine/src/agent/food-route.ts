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
  foodRowsRequest,
  foodRowsResult,
  foodTurnRequest,
  foodTurnResult,
} from "./food-contract.ts";
import { readRows, runFoodTurn } from "./food-turn.ts";
import { createAgentDriver } from "./own-key-driver.ts";

export const foodTurnPath = "/api/food/agent/turn";
export const foodRowsPath = "/api/food/agent/rows";

/** Runs one food chat turn, or reads rows again; neither logs anything. */
export function mountFoodTurn(app: Hono<AuthEnv>, deps: OperationDependencies) {
  const limit = bodyLimit({
    maxSize: foodRequestBytes,
    onError: (context) =>
      context.json({ error: { code: "body_too_large" } }, 413),
  });
  app.on(
    ["POST"],
    [foodRowsPath],
    ...photoGuards(deps),
    limit,
    async (context) => {
      const request = foodRowsRequest.safeParse(
        await context.req.json().catch(() => undefined),
      );
      if (!request.success) throw new OperationError(400, "invalid_request");
      const rows = readRows(deps, currentPerson(context), request.data.rows);
      return context.json(foodRowsResult.parse({ rows }));
    },
  );
  app.on(
    ["POST"],
    [foodTurnPath],
    ...photoGuards(deps),
    limit,
    async (context) => {
      const driver = createAgentDriver(deps.config);
      if (!driver)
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
        driver,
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
