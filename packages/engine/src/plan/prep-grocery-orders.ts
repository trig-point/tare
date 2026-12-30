import type { Database } from "better-sqlite3";
import { shiftDay } from "../logging/day.ts";
import { listPlacedGroceryIntents } from "../queries/plan-orders/list-placed-grocery-intents.ts";
import { selectLatestClaim } from "../queries/plan-orders/select-latest-claim.ts";
import { cartLines } from "./order-carts.ts";

export function placedGroceryOrders(
  database: Database,
  userId: number,
  prepDay: string,
) {
  const intents = listPlacedGroceryIntents(database, {
    user_id: userId,
    first_day: shiftDay(prepDay, -7),
    prep_day: prepDay,
  });
  return intents.flatMap(({ id, day }) => {
    // Placement ends checkout, so the latest claim holds the placed cart.
    const claim = selectLatestClaim(database, {
      user_id: userId,
      intent_id: id,
    });
    if (claim?.result_kind !== "placed" && claim?.resolution !== "placed")
      return [];
    const { items, unmatched_lines } = cartLines(
      database,
      userId,
      claim.cart_id,
    );
    return [
      {
        order_intent_id: id,
        day,
        has_unmatched_lines: unmatched_lines.length > 0,
        items: items.map(({ name, quantity }) => ({ name, quantity })),
      },
    ];
  });
}
