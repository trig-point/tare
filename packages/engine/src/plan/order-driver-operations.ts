import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import {
  assertRestaurantReference,
  cartReasons,
  intentPayer,
  reportCart,
  unmatchedReasons,
} from "./order-carts.ts";
import { claimOrder, requireIntent } from "./order-claims.ts";
import { listDueOrders } from "./order-due.ts";
import {
  assertTransition,
  intentStates,
  type Resolution,
  resolutions,
  resultKinds,
} from "./order-lifecycle.ts";
import { askAboutUncertainOrder, askForReason } from "./order-questions.ts";
import { reportResult, resolveUncertain } from "./order-results.ts";
import { windowOpenNow } from "./order-window.ts";
import { reconcilePayerCards } from "./payer-cards.ts";
import { deliveryLabels, payerChannels } from "./payers.ts";
import {
  paymentCards,
  paymentCardsBodyLimit,
  storePaymentCards,
} from "./payment-cards.ts";
import { tipRangeSchema } from "./tip-ranges.ts";

const money = zod.number().int().min(0).max(1_000_000);
const cartItem = zod.strictObject({
  name: zod.string().trim().min(1).max(80),
  quantity: zod.string().trim().min(1).max(40),
  price_cents: money,
});
const consistentCart = (cart: {
  restaurant_item_id?: number | null;
  restaurant_variant?: string | null;
  tip_cents: number;
  weather_extra_cents?: number | null;
}) =>
  (cart.restaurant_item_id == null) === (cart.restaurant_variant == null) &&
  (cart.weather_extra_cents ?? 0) <= cart.tip_cents;
const unmatchedLine = zod.strictObject({
  name: cartItem.shape.name,
  quantity: cartItem.shape.quantity,
  reason: zod.enum(unmatchedReasons),
});
// 60 items and 60 unmatched lines stay under this even with every character escaped.
const cartBodyLimit = 131_072;
const cartFields = {
  items: zod.array(cartItem).min(1).max(60),
  unmatched_lines: zod.array(unmatchedLine).max(60).default([]),
  subtotal_cents: money,
  tip_cents: money,
  total_cents: money,
  restaurant_item_id: zod.number().int().min(1).nullish(),
  restaurant_variant: zod.string().max(80).nullish(),
  over_limit_reason: zod.string().trim().min(1).max(200).optional(),
  distance_miles: zod.number().min(0).max(100).nullish(),
  weather_extra_cents: money.nullish(),
};
const intentId = zod.number().int().min(1);
const cartInput = zod
  .strictObject({
    intent_id: intentId,
    ...cartFields,
    payer: zod.string().trim().min(1).max(40).optional(),
    delivery: zod.enum(deliveryLabels).optional(),
  })
  .refine(consistentCart);
const mutationId = zod.uuid().transform((value) => value.toLowerCase());

const storedCart = zod.strictObject({
  items: zod.array(
    zod.strictObject({
      position: zod.number().int(),
      name: zod.string(),
      quantity: zod.string(),
      price_cents: zod.number().int(),
    }),
  ),
  unmatched_lines: zod.array(
    zod.strictObject({
      name: zod.string(),
      quantity: zod.string(),
      reason: zod.enum(unmatchedReasons),
    }),
  ),
  subtotal_cents: zod.number().int(),
  tip_cents: zod.number().int(),
  total_cents: zod.number().int(),
  restaurant_item_id: zod.number().int().nullable(),
  restaurant_variant: zod.string().nullable(),
  over_limit_reason: zod.string().nullable(),
  distance_miles: zod.number().nullable(),
  weather_extra_cents: zod.number().int().nullable(),
});
const claimSchema = zod.strictObject({
  mutation_id: zod.string(),
  cart: storedCart,
  payer: zod.string(),
  delivery: zod.enum(deliveryLabels),
  card_id: zod.string().nullable(),
  window_end: zod.string(),
  expired: zod.boolean(),
  result: zod
    .strictObject({
      kind: zod.enum(resultKinds),
      total_cents: zod.number().int().nullable(),
      out_of_pocket_cents: zod.number().int().nullable(),
      overage_cents: zod.number().int().nullable(),
      external_order_id: zod.string().nullable(),
      failure_reason: zod.string().nullable(),
      at: zod.string().nullable(),
    })
    .nullable(),
  resolution: zod
    .strictObject({
      outcome: zod.enum(resolutions),
      total_cents: zod.number().int().nullable(),
      at: zod.string().nullable(),
    })
    .nullable(),
});
const resultInput = zod.discriminatedUnion("kind", [
  zod.strictObject({
    kind: zod.literal("placed"),
    total_cents: money,
    out_of_pocket_cents: money,
    external_order_id: zod.string().trim().min(1).max(120),
  }),
  zod.strictObject({
    kind: zod.literal("failed"),
    reason: zod.string().trim().min(1).max(200),
  }),
  zod.strictObject({
    kind: zod.literal("cart_changed"),
    cart: zod.strictObject(cartFields).refine(consistentCart),
  }),
]);
const dueOrder = zod.strictObject({
  intent_id: zod.number().int(),
  status: zod.enum(["needs_cart", "claimable"]),
  day: zod.iso.date(),
  purpose: zod.enum(payerChannels),
  window: zod.strictObject({ start: zod.string(), end: zod.string() }),
  window_end: zod.iso.datetime(),
  estimate_cents: zod.number().int(),
  lines: zod.array(
    zod.strictObject({
      position: zod.number().int(),
      name: zod.string(),
      quantity: zod.string(),
      estimate_cents: zod.number().int(),
    }),
  ),
  payer: zod.string(),
  delivery: zod.enum(deliveryLabels),
  card_id: zod.string().nullable(),
  remaining_cents: zod.number().int().nullable(),
  allowance_cents: zod.number().int(),
  tip_ranges: zod.array(tipRangeSchema),
  weather_extra_cents: zod.number().int(),
  cart: storedCart.nullable(),
  last_failure: zod.string().nullable(),
});

export const planOrderDriverOperations = [
  defineOperation({
    name: "report_payment_cards",
    method: "POST",
    path: "/api/plan/payment-cards",
    modes: ["access", "fallback"],
    callerClass: "browser_and_agent",
    admin: false,
    bodyLimit: paymentCardsBodyLimit,
    description:
      "Report the whole list of cards on the person's ordering account; it replaces the stored list. cards holds 0 to 30, each with card_id (the vendor's opaque id, unique in the list; a value that is a card number is refused), brand (up to 20 characters, no digits) and last_four (exactly four digits, as a string). Send an empty list only after a successful read that found none. Never send a card number. The reply gives only when the list was stored.",
    input: zod.strictObject({ cards: paymentCards }),
    output: zod.strictObject({ reported_at: zod.iso.datetime() }),
    handler(input, context) {
      const person = operationPerson(context);
      const reported_at = context.clock.now().toISOString();
      writeTransaction(context.database, () => {
        storePaymentCards(
          context.database,
          person.id,
          input.cards,
          reported_at,
        );
        reconcilePayerCards(
          context.database,
          person.id,
          new Date(reported_at),
          context.questionKinds,
        );
      });
      return { status: 200, body: { reported_at } };
    },
  }),
  defineOperation({
    name: "report_order_cart",
    method: "POST",
    path: "/api/plan/orders/cart",
    modes: ["access", "fallback"],
    callerClass: "browser_and_agent",
    admin: false,
    bodyLimit: cartBodyLimit,
    description: `Report the cart the driver built for an approved, awaiting_confirm or claimable order intent while its window is open. It stores the exact cart: items (1 to 60, each with name, quantity text and price_cents), subtotal, tip and total in cents, for a lunch the restaurant item (restaurant_item_id and restaurant_variant, the empty variant being the item itself), an over_limit_reason and distance_miles (the delivery distance, 0 to 100; omit it or send null when unknown) and weather_extra_cents (the part of tip_cents added for bad weather, at most tip_cents). payer and delivery are the labels of the due order the cart was built for; a mismatch is refused (cart_payer_mismatch), and a home delivery order needs both (cart_payer_required). For the extra: take the amount from the due order the cart was built from, add it to the tip once before any limit check, and report it; omit it when none applied. It never enters placing. For groceries, unmatched_lines lists the planned lines the store could not supply (0 to 60, each with name, quantity text and reason: ${unmatchedReasons.join(", ")}); a lunch cart with any is refused (unmatched_lines_on_lunch). An identical current cart changes nothing and returns reason null (distance_miles, weather_extra_cents, over_limit_reason, the unmatched reasons and the order of unmatched lines are not compared; which lines are unmatched, by name and quantity, is); any other cart replaces the current one. Every new cart, lunch or groceries, waits for the person, with auto_order on too. The reply gives the intent's state (awaiting_confirm with over_limit or needs_confirmation for a new cart; unchanged, with a null reason, for an identical one), the reason for it, and the cart's out-of-pocket amount. For any reason the person is asked, and the intent stays awaiting_confirm until they answer.`,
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
        const intent = requireIntent(
          context.database,
          person.id,
          input.intent_id,
        );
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
        const payer = intentPayer(context.database, person.id, intent.payer_id);
        // The deployed driver sends neither field, so only a home payer requires them.
        if (
          payer.delivery === "home" &&
          (input.payer === undefined || input.delivery === undefined)
        )
          throw new OperationError(409, "cart_payer_required");
        if (
          (input.payer !== undefined &&
            input.payer.toLowerCase() !== payer.name.toLowerCase()) ||
          (input.delivery !== undefined && input.delivery !== payer.delivery)
        )
          throw new OperationError(409, "cart_payer_mismatch");
        const item = input.restaurant_item_id ?? null;
        const variant = input.restaurant_variant ?? null;
        assertRestaurantReference(
          context.database,
          person.id,
          intent.purpose,
          item,
          variant,
        );
        const report = reportCart(
          context.database,
          intent,
          {
            ...input,
            restaurant_item_id: item,
            restaurant_variant: variant,
            over_limit_reason: input.over_limit_reason ?? null,
            distance_miles: input.distance_miles ?? null,
            weather_extra_cents: input.weather_extra_cents || null,
          },
          now.toISOString(),
        );
        askForReason(
          context.database,
          intent,
          report.reason,
          now,
          context.questionKinds,
        );
        return report;
      });
      return { status: 200, body: { intent_id: input.intent_id, ...body } };
    },
  }),
  defineOperation({
    name: "list_due_orders",
    method: "GET",
    path: "/api/plan/due-orders",
    modes: ["access", "fallback"],
    callerClass: "browser_and_agent",
    admin: false,
    description:
      "List today's order intents the driver can act on: approved or claimable, window open now, and the payer still allowing the channel, weekday and window. Each is needs_cart (report a cart) or claimable (claim it), with its purpose, lines or lunch estimate, payer and delivery labels, the id of the card chosen for the payer (card_id, null for the account's default), window and window_end (its end as an ISO instant), the payer's remaining budget (null for an uncapped payer), the cart's allowance in cents, the tip ranges (up_to_miles, null on the farthest, and tip_cents), the bad-weather extra to add to the tip when the driver finds bad weather (weather_extra_cents, 0 when off), the current cart (claimable only) and the reason of the last failed attempt.",
    input: zod.strictObject({}),
    output: zod.strictObject({ orders: zod.array(dueOrder) }),
    handler(_input, context) {
      const orders = listDueOrders(
        context.database,
        operationPerson(context),
        context.clock.now(),
      );
      return { status: 200, body: { orders } };
    },
  }),
  defineOperation({
    name: "claim_order",
    method: "POST",
    path: "/api/plan/orders/claim",
    modes: ["access", "fallback"],
    callerClass: "browser_and_agent",
    admin: false,
    bodyLimit: 1024,
    description:
      "Claim a claimable order intent for checkout with a UUID mutation_id. Within limits it moves to placing and the reply carries the claim: the cart, payer and delivery labels, the card to pay with (card_id, null for the account's default) and the window end, after which checkout is void (expired true). Over the limit it returns over_limit true with no claim and the intent awaits the person (out_of_pocket_cents says by how much) and the person is asked; list due orders again later. A retry with the same mutation_id returns the first claim with its current state, result and resolution. Another claim of a placing intent fails with 409 order_claimed. A chosen card that is not in the last reported list fails with 409 payer_card_missing, writes nothing and leaves the intent claimable. Errors: 404 not_found; 409 payer_card_missing, order_claimed, order_window_closed, order_transition_not_allowed, mutation_conflict.",
    input: zod.strictObject({ intent_id: intentId, mutation_id: mutationId }),
    output: zod.strictObject({
      intent_id: zod.number().int(),
      state: zod.enum(intentStates),
      over_limit: zod.boolean(),
      out_of_pocket_cents: zod.number().int().nullable(),
      claim: claimSchema.nullable(),
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const body = writeTransaction(context.database, () => {
        const claimed = claimOrder(context.database, person, input, now);
        if (claimed.over_limit)
          askForReason(
            context.database,
            requireIntent(context.database, person.id, input.intent_id),
            "over_limit",
            now,
            context.questionKinds,
          );
        return claimed;
      });
      return { status: 200, body };
    },
  }),
  defineOperation({
    name: "report_order_result",
    method: "POST",
    path: "/api/plan/orders/result",
    modes: ["access", "fallback"],
    callerClass: "browser_and_agent",
    admin: false,
    bodyLimit: cartBodyLimit,
    description:
      "Report how a claimed checkout ended, keyed by the claim's mutation_id and its intent_id. result is one of: placed (total_cents, out_of_pocket_cents, external_order_id; Tare judges the out-of-pocket amount itself, so a total over the allowance leaves the intent uncertain and the claim's overage_cents says by how much), failed (reason; nothing was bought), or cart_changed (cart, the checkout cart as for report_order_cart, with its unmatched_lines again; nothing was bought). After a claim do not read the weather again: on cart_changed send the claimed cart's weather_extra_cents if the tip still includes it. The first result for a claim wins: a later report returns applied false with the stored result. It also reports applied false once the person resolved the claim. A cart_changed result that needs an answer asks the person, and so does a placed result that leaves the intent uncertain. A failed result inside the window returns the intent to approved; after the window, or on an uncertain intent, it is failed. Errors: 404 not_found, restaurant_item_not_found; 400 restaurant_item_on_groceries, unmatched_lines_on_lunch; 409 mutation_conflict, order_transition_not_allowed.",
    input: zod.strictObject({
      intent_id: intentId,
      mutation_id: mutationId,
      result: resultInput,
    }),
    output: zod.strictObject({
      applied: zod.boolean(),
      intent_id: zod.number().int(),
      state: zod.enum(intentStates),
      reason: zod.enum(cartReasons).nullable(),
      claim: claimSchema,
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const { result } = input;
      const now = context.clock.now();
      const body = writeTransaction(context.database, () => {
        const outcome = reportResult(
          context.database,
          person,
          {
            intent_id: input.intent_id,
            mutation_id: input.mutation_id,
            result:
              result.kind === "cart_changed"
                ? {
                    kind: "cart_changed",
                    cart: {
                      ...result.cart,
                      restaurant_item_id:
                        result.cart.restaurant_item_id ?? null,
                      restaurant_variant:
                        result.cart.restaurant_variant ?? null,
                      over_limit_reason: result.cart.over_limit_reason ?? null,
                      distance_miles: result.cart.distance_miles ?? null,
                      weather_extra_cents:
                        result.cart.weather_extra_cents || null,
                    },
                  }
                : result,
          },
          now,
        );
        if (outcome.applied) {
          const intent = requireIntent(
            context.database,
            person.id,
            input.intent_id,
          );
          if (outcome.state === "uncertain")
            askAboutUncertainOrder(
              context.database,
              intent,
              now,
              context.questionKinds,
            );
          else
            askForReason(
              context.database,
              intent,
              outcome.reason,
              now,
              context.questionKinds,
            );
        }
        return outcome;
      });
      return { status: 200, body };
    },
  }),
  defineOperation({
    name: "resolve_order",
    method: "POST",
    path: "/api/plan/orders/resolve",
    modes: ["access", "fallback"],
    callerClass: "browser",
    admin: false,
    bodyLimit: 1024,
    description:
      "Resolve an uncertain order intent as placed (with total_cents), not_placed or abandoned, with a UUID mutation_id. Placed counts the total against the intent's own day; not_placed makes it failed; abandoned cancels it. A retry with the same mutation_id and outcome returns the stored resolution. The driver's result is never overwritten.",
    input: zod
      .strictObject({
        intent_id: intentId,
        mutation_id: mutationId,
        outcome: zod.enum(resolutions),
        total_cents: money.optional(),
      })
      .refine(
        (
          resolve,
        ): resolve is typeof resolve &
          (
            | { outcome: "placed"; total_cents: number }
            | {
                outcome: Exclude<Resolution, "placed">;
                total_cents?: undefined;
              }
          ) =>
          (resolve.outcome === "placed") ===
          (resolve.total_cents !== undefined),
      ),
    output: zod.strictObject({
      intent_id: zod.number().int(),
      state: zod.enum(intentStates),
      claim: claimSchema,
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const body = writeTransaction(context.database, () =>
        resolveUncertain(
          context.database,
          person.id,
          input.outcome === "placed"
            ? { ...input, total_cents: input.total_cents }
            : { ...input, total_cents: null },
          context.clock.now(),
        ),
      );
      return { status: 200, body };
    },
  }),
];
