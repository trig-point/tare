import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { insertEmptyRestaurantVariant } from "../queries/plan-orders/insert-empty-restaurant-variant.ts";
import { selectOrderIntent } from "../queries/plan-orders/select-order-intent.ts";
import { selectRestaurantVariant } from "../queries/plan-orders/select-restaurant-variant.ts";
import { cartReasons, reportCart } from "./order-carts.ts";
import { assertTransition, intentStates } from "./order-lifecycle.ts";
import { windowOpenNow } from "./order-window.ts";

const money = zod.number().int().min(0).max(1_000_000);
const cartItem = zod.strictObject({
  name: zod.string().trim().min(1).max(80),
  quantity: zod.string().trim().min(1).max(40),
  price_cents: money,
});
// 60 items of these lengths plus a reason stay under the body limit even with every character escaped.
const cartInput = zod
  .strictObject({
    intent_id: zod.number().int().min(1),
    items: zod.array(cartItem).min(1).max(60),
    subtotal_cents: money,
    tip_cents: money,
    total_cents: money,
    restaurant_item_id: zod.number().int().min(1).nullish(),
    restaurant_variant: zod.string().max(80).nullish(),
    over_limit_reason: zod.string().trim().min(1).max(200).optional(),
  })
  .refine(
    (cart) =>
      (cart.restaurant_item_id == null) === (cart.restaurant_variant == null),
  );

export const planOrderDriverOperations = [
  defineOperation({
    name: "report_order_cart",
    method: "POST",
    path: "/api/plan/orders/cart",
    modes: ["access", "fallback"],
    callerClass: "browser_and_agent",
    admin: false,
    bodyLimit: 65_536,
    description:
      "Report the cart the driver built for an approved, awaiting_confirm or claimable order intent while its window is open. It stores the exact cart: items (1 to 60, each with name, quantity text and price_cents), subtotal, tip and total in cents, for a lunch the restaurant item (restaurant_item_id and restaurant_variant, the empty variant being the item itself) and an over_limit_reason. It never enters placing. An identical current cart changes nothing and returns reason null; any other cart replaces the current one. The reply gives the intent's state (claimable, or awaiting_confirm when the cart is over the limit, needs confirmation or differs from a cart stored before), the reason for it, and the cart's out-of-pocket amount.",
    input: cartInput,
    output: zod.strictObject({
      intent_id: zod.number().int(),
      state: zod.enum(intentStates),
      reason: zod.enum(cartReasons).nullable(),
      out_of_pocket_cents: zod.number().int(),
      changed: zod.boolean(),
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const body = writeTransaction(context.database, () => {
        const [intent] = selectOrderIntent(context.database, {
          user_id: person.id,
          id: input.intent_id,
        });
        if (!intent) throw new OperationError(404, "not_found");
        assertTransition(intent.state, "report_cart", "awaiting_confirm");
        if (
          !windowOpenNow(
            person,
            intent.day,
            intent.start_minute,
            intent.end_minute,
            now,
          )
        )
          throw new OperationError(409, "order_window_closed");
        const item = input.restaurant_item_id ?? null;
        const variant = input.restaurant_variant ?? null;
        if (item !== null && variant !== null) {
          if (intent.purpose !== "lunch")
            throw new OperationError(400, "restaurant_item_on_groceries");
          // An import with no price or nutrition writes no variant row, yet the picks list offers "".
          if (variant === "")
            insertEmptyRestaurantVariant(context.database, {
              user_id: person.id,
              item_id: item,
            });
          if (
            selectRestaurantVariant(context.database, {
              user_id: person.id,
              item_id: item,
              variant,
            }).length === 0
          )
            throw new OperationError(404, "restaurant_item_not_found");
        }
        return reportCart(
          context.database,
          intent,
          {
            ...input,
            restaurant_item_id: item,
            restaurant_variant: variant,
            over_limit_reason: input.over_limit_reason ?? null,
          },
          now.toISOString(),
        );
      });
      return { status: 200, body: { intent_id: input.intent_id, ...body } };
    },
  }),
];
