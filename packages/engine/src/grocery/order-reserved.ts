import { z } from "zod";
import { OperationError } from "../operations/registry.ts";
import { readOrder } from "../queries/grocery/read-order.ts";
import { readOrderFreezeLines } from "../queries/grocery/read-order-freeze-lines.ts";
import { readOrderFreezePlans } from "../queries/grocery/read-order-freeze-plans.ts";
import { readOrderFreezes } from "../queries/grocery/read-order-freezes.ts";
import { hash, type listOrderInput } from "./order-preview.ts";
import type { OrderContext } from "./orders.ts";
import { runnerId } from "./reserved-ids.ts";
import { readGrocery } from "./store.ts";

const stepSummary = z.strictObject({
  number: z.number(),
  kind: z.string(),
  state: z.string(),
});

const planSummary = z.strictObject({
  number: z.number(),
  runner_id: runnerId,
  line_ids: z.array(z.string()),
  plan_hash: hash,
  request: z
    .strictObject({ state: z.string(), steps: z.array(stepSummary) })
    .nullable(),
});

export const reservedOrderOutput = z.strictObject({
  freezes: z
    .array(
      z.strictObject({
        freeze_id: z.number(),
        order_revision: z.number(),
        state: z.string(),
        created_at: z.string(),
        plans: z.array(planSummary),
      }),
    )
    .max(60),
});

export function readReservedGrocery(
  { database, user_id }: OrderContext,
  input: z.output<typeof listOrderInput>,
) {
  return database.transaction(() => {
    const order = readOrder(database, { ...input, user_id });
    if (!order) throw new OperationError(404, "grocery_not_found");
    const freezes = readOrderFreezes(database, { order_id: order.id, user_id });
    if (!freezes.length) return { freezes: [] };
    const params = {
      freeze_ids: JSON.stringify(freezes.map(({ freeze_id }) => freeze_id)),
    };
    const plans = Map.groupBy(
      readOrderFreezePlans(database, params),
      ({ freeze_id }) => freeze_id,
    );
    const lines = Map.groupBy(
      readOrderFreezeLines(database, params),
      ({ freeze_id, plan_number }) => `${freeze_id}:${plan_number}`,
    );
    return {
      freezes: freezes.map((freeze) => ({
        ...freeze,
        plans: (plans.get(freeze.freeze_id) ?? []).map(
          ({ freeze_id, number, runner_id, plan_hash }) => {
            const found = readGrocery(database, user_id, runner_id);
            return {
              number,
              runner_id,
              plan_hash,
              line_ids: (lines.get(`${freeze_id}:${number}`) ?? []).map(
                ({ source_line_id }) => source_line_id,
              ),
              request: found && {
                state: found.request.state,
                steps: found.steps.map(({ number, kind, state }) => ({
                  number,
                  kind,
                  state,
                })),
              },
            };
          },
        ),
      })),
    };
  })();
}
