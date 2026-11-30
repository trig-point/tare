import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { loadConfig } from "../../src/config.ts";
import { writeTransaction } from "../../src/db.ts";
import { ownedFoodValues } from "../../src/foods/create.ts";
import {
  acquireGroceryBatchLease,
  type BatchFence,
} from "../../src/grocery/batch-lease.ts";
import {
  createGroceryService,
  type GroceryService,
} from "../../src/grocery/flow.ts";
import {
  currentNonce,
  insertGroceryRequest,
  readGrocery,
} from "../../src/grocery/store.ts";
import { createGroceryClient } from "../../src/grocy/grocery.ts";
import type { PantryService } from "../../src/pantry/service.ts";
import { accessConfig } from "../auth-support.ts";
import { createPantryService, grocy, json } from "./pantry-fake.ts";
import { disabledStock } from "./stock.ts";

import { twoUsers } from "./two-users.ts";

export const batchPath = "/api/pantry/groceries/batch";
export const newDraft = {
  batch_id: null,
  batch_revision: null,
  line: null,
  line_revision: null,
  fields: {},
};
export const endActions = ["discard", "cancel", "close"] as const;
export const routes = [
  ["read", "", undefined],
  ["draft", "/draft", newDraft],
  ...endActions.map(
    (action) =>
      [action, `/${action}`, { batch_id: 1, batch_revision: 1 }] as const,
  ),
] as const;
export const version = (batch: { id: number; revision: number }) => ({
  batch_id: batch.id,
  batch_revision: batch.revision,
});
const clock = { now: () => new Date("2026-01-01T00:00:00Z") };

export async function batchFixture(
  context: TestContext,
  mode: "access" | "fallback",
  available = true,
) {
  const config = {
    ...loadConfig({ DATABASE_URL: ":memory:" }),
    ...(mode === "access" ? accessConfig : {}),
    grocy: { ...grocy } as typeof grocy | null,
  };
  let inFlight = false;
  const refreshAll = context.mock.fn();
  const setup = await twoUsers(context, mode, {
    stock: disabledStock,

    config,
    pantry: new Proxy({} as PantryService, {
      get: (_target, key) => Reflect.get(pantry, key),
    }),
    grocery: available
      ? new Proxy({} as GroceryService, {
          get: (_target, key) =>
            key === "executeInFlight"
              ? () => inFlight || grocery.executeInFlight()
              : Reflect.get(grocery, key),
        })
      : undefined,
    homeAssistant: { refreshAll },
  });
  const { database, admin } = setup;
  const userId = admin.user.id;
  const options = { database, config: grocy, ownerId: userId, clock };
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient(options),
    refresh: async () => {},
  });
  const pantry = createPantryService({
    ...options,
    groceryInFlight: () => grocery.executeInFlight(),
  });
  refreshAll.mock.resetCalls();

  const read = () => json(admin, batchPath);
  const post = (action: string, body: unknown) =>
    json(admin, `${batchPath}/${action}`, body);
  const draft = async (input = {}) => {
    const result = await post("draft", { ...newDraft, ...input });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(result.body.batch);
    return result.body.batch;
  };
  const lease = (batchId: number) => {
    const fence = acquireGroceryBatchLease(
      database,
      userId,
      batchId,
      clock.now().getTime(),
    );
    assert.ok(fence);
    return fence;
  };
  const reserve = (fence: BatchFence, line: number) => {
    const mutationId = randomUUID();
    database
      .prepare(
        "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, ?, ?)",
      )
      .run(userId, mutationId, fence.batch_id, line);
    const { request } = writeTransaction(database, (scope) =>
      insertGroceryRequest(
        scope,
        {
          userId,
          ownerId: userId,
          mutationId,
          fence,
          plan: "{}",
          steps: ["stock_add"],
          generation: 1,
          restoreNonce: currentNonce(database),
          food: {
            values: ownedFoodValues({
              name: "Example grains",
              serving_size: 50,
              serving_unit: "g",
              kcal: 170,
              provenance: "estimated",
            }),
          },
        },
        clock,
      ),
    );
    return {
      mutationId,
      id: request.id,
      read: () => readGrocery(database, userId, mutationId),
    };
  };
  return {
    ...setup,
    config,
    read,
    post,
    draft,
    lease,
    reserve,
    refreshAll,
    clock,
    setInFlight(value: boolean) {
      inFlight = value;
    },
  };
}
