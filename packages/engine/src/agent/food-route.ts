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
} from "./food-contract.ts";
import { readRows } from "./food-turn.ts";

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
}
