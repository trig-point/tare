import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { scopeDatabase } from "../db.ts";
import { selectCartRestaurant } from "../queries/plan-orders/select-cart-restaurant.ts";
import { selectEarlierOrderCart } from "../queries/plan-orders/select-earlier-order-cart.ts";
import { selectLatestClaim } from "../queries/plan-orders/select-latest-claim.ts";
import { selectOrderIntent } from "../queries/plan-orders/select-order-intent.ts";
import { setCartAllowance } from "../queries/plan-orders/set-cart-allowance.ts";
import { supersedeOrderQuestions } from "../queries/plan-orders/supersede-order-questions.ts";
import {
  type ApplyOutcome,
  createQuestion,
  type QuestionKind,
} from "../questions/kinds.ts";
import {
  cartAllowance,
  outOfPocket,
  remainingOnDay,
  withinLimits,
} from "./order-budget.ts";
import {
  type CartReason,
  intentPayer,
  latestCart,
  type StoredCart,
} from "./order-carts.ts";
import { cartView } from "./order-claims.ts";
import {
  type IntentEvent,
  moveIntent,
  type orderQuestionKinds,
  orderQuestionSubject,
} from "./order-lifecycle.ts";
import { resolveUncertain } from "./order-results.ts";
import { storedPlanSettings } from "./weeks.ts";

export type OrderAsk = Exclude<
  (typeof orderQuestionKinds)[number],
  "order_uncertain"
>;

const answerSchemas = {
  confirm_order: zod.discriminatedUnion("action", [
    zod.strictObject({ action: zod.literal("yes") }),
    zod.strictObject({ action: zod.literal("no") }),
  ]),
  order_over_limit: zod.discriminatedUnion("action", [
    zod.strictObject({ action: zod.literal("approve_once") }),
    zod.strictObject({ action: zod.literal("skip") }),
  ]),
};
const uncertainAnswer = zod.discriminatedUnion("action", [
  zod.strictObject({
    action: zod.literal("placed"),
    total_cents: zod.number().int().min(0).max(1_000_000),
  }),
  zod.strictObject({ action: zod.literal("not_placed") }),
  zod.strictObject({ action: zod.literal("abandoned") }),
]);
const cartExtras = zod.object({
  intent_id: zod.number().int(),
  cart_id: zod.number().int(),
});
const overLimitExtras = cartExtras.extend({
  out_of_pocket_cents: zod.number().int().min(0),
});

interface AskedIntent {
  readonly id: number;
  readonly user_id: number;
  readonly purpose: string;
  readonly payer_id: number;
  readonly day: string;
}

const reasonAsks: Record<CartReason, OrderAsk> = {
  needs_confirmation: "confirm_order",
  over_limit: "order_over_limit",
};

const dollars = (cents: number) =>
  `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

/** The prompt names the first few left-out lines; the card lists them all. */
function missingText(lines: StoredCart["unmatched_lines"]) {
  if (lines.length === 0) return "";
  const shown = 5;
  const named = lines
    .slice(0, shown)
    .map((line) => `${line.name} (${line.quantity})`)
    .join(", ");
  const more = lines.length > shown ? ` and ${lines.length - shown} more` : "";
  return ` Not in the cart: ${named}${more}.`;
}

/** The cart's restaurant meal for one serving, or undefined when it names no restaurant item. */
function cartRestaurant(database: Database, userId: number, cartId: number) {
  const [row] = selectCartRestaurant(database, {
    user_id: userId,
    cart_id: cartId,
  });
  if (!row) return undefined;
  const { restaurant_name, item_name, ...nutrition } = row;
  return {
    name: restaurant_name,
    item: item_name,
    nutrition: nutrition.kcal === null ? null : nutrition,
  };
}

/** The dish of the cart before this one, when this one orders another item or variant. */
function earlierDish(
  database: Database,
  intent: AskedIntent,
  cart: StoredCart,
) {
  const earlier = selectEarlierOrderCart(database, {
    user_id: intent.user_id,
    intent_id: intent.id,
    id: cart.id,
  });
  if (
    !earlier ||
    (earlier.restaurant_item_id === cart.restaurant_item_id &&
      earlier.restaurant_variant === cart.restaurant_variant)
  )
    return undefined;
  const meal = cartRestaurant(database, intent.user_id, earlier.id);
  if (!meal) return undefined;
  const variant = earlier.restaurant_variant
    ? ` (${earlier.restaurant_variant})`
    : "";
  return `${meal.name} ${meal.item}${variant}`;
}

/** What the intent's current cart costs the person now, and whether the limits allow it. */
function currentAmount(
  database: Database,
  intent: AskedIntent,
  cart: StoredCart,
) {
  const payer = intentPayer(database, intent.user_id, intent.payer_id);
  const remaining = remainingOnDay(
    database,
    intent.user_id,
    payer,
    intent.day,
    intent.id,
  );
  const allowance = cartAllowance(
    storedPlanSettings(database, intent.user_id).overage_cap_cents,
    cart.approved_out_of_pocket_cents,
  );
  return {
    payer,
    shortfall: outOfPocket(cart.total_cents, remaining),
    within: withinLimits(cart.total_cents, remaining, allowance),
  };
}

function supersedeOpenQuestions(
  database: Database,
  intent: { readonly id: number; readonly user_id: number },
  at: Date,
  answeringQuestionId?: number,
) {
  supersedeOrderQuestions(
    database,
    { now: at.toISOString() },
    {
      user_id: intent.user_id,
      subject_ref: orderQuestionSubject(intent.id),
      except_id: answeringQuestionId ?? 0,
    },
  );
}

/**
 * Asks the person about the intent's current cart, closing its other open order questions
 * except the one being answered. The amount is read from the cart now, never passed in, so a
 * question and its answer apply to the same amount. Callers hold the write transaction.
 */
export function askAboutOrder(
  database: Database,
  intent: AskedIntent,
  ask: OrderAsk,
  at: Date,
  questionKinds: ReadonlyMap<string, QuestionKind>,
  answeringQuestionId?: number,
) {
  supersedeOpenQuestions(database, intent, at, answeringQuestionId);
  const cart = latestCart(database, intent.user_id, intent.id);
  if (!cart || cart.cleared_at !== null)
    throw new Error("Order intent has no current cart");
  const { payer, shortfall } = currentAmount(database, intent, cart);
  const overLimit = ask === "order_over_limit";
  const restaurant = cartRestaurant(database, intent.user_id, cart.id);
  const named = restaurant ? `${restaurant.name} ` : "";
  const before = earlierDish(database, intent, cart);
  const prompt = overLimit
    ? `This ${named}order needs ${dollars(shortfall)} of your own money.`
    : `Place this ${named}order for ${dollars(cart.total_cents)}?`;
  return createQuestion(
    database,
    {
      userId: intent.user_id,
      kind: ask,
      subjectRef: orderQuestionSubject(intent.id),
      prompt:
        (before ? `${prompt} Earlier dish: ${before}.` : prompt) +
        missingText(cart.unmatched_lines),
      answerSchema: {
        ...zod.toJSONSchema(answerSchemas[ask], {
          target: "draft-7",
          io: "input",
        }),
        intent_id: intent.id,
        purpose: intent.purpose,
        delivery: payer.delivery,
        cart: cartView(database, intent.user_id, cart.id),
        cart_id: cart.id,
        ...(restaurant ? { restaurant } : {}),
        ...(overLimit ? { out_of_pocket_cents: shortfall } : {}),
      },
    },
    { now: () => at },
    questionKinds,
  );
}

/** The one reason-to-question mapping; a null reason asks nothing. */
export function askForReason(
  database: Database,
  intent: AskedIntent,
  reason: CartReason | null,
  at: Date,
  questionKinds: ReadonlyMap<string, QuestionKind> | undefined,
) {
  if (reason === null) return;
  if (!questionKinds) throw new Error("Question kinds missing");
  askAboutOrder(database, intent, reasonAsks[reason], at, questionKinds);
}

/**
 * Asks whether an uncertain order went through. The cart, label and totals come from the latest
 * claim, which is what the driver checked out, not from the intent's current cart.
 */
export function askAboutUncertainOrder(
  database: Database,
  intent: Pick<AskedIntent, "id" | "user_id" | "purpose">,
  at: Date,
  questionKinds: ReadonlyMap<string, QuestionKind> | undefined,
) {
  if (!questionKinds) throw new Error("Question kinds missing");
  supersedeOpenQuestions(database, intent, at);
  const claim = selectLatestClaim(database, {
    user_id: intent.user_id,
    intent_id: intent.id,
  });
  if (!claim) throw new Error("Uncertain intent has no claim");
  const cart = cartView(database, intent.user_id, claim.cart_id);
  const restaurant = cartRestaurant(database, intent.user_id, claim.cart_id);
  const named = restaurant ? `${restaurant.name} ` : "";
  return createQuestion(
    database,
    {
      userId: intent.user_id,
      kind: "order_uncertain",
      subjectRef: orderQuestionSubject(intent.id),
      prompt: `Did the ${dollars(claim.result_total_cents ?? cart.total_cents)} ${named}order go through?`,
      answerSchema: {
        ...zod.toJSONSchema(uncertainAnswer, {
          target: "draft-7",
          io: "input",
        }),
        intent_id: intent.id,
        purpose: intent.purpose,
        delivery: claim.delivery_label,
        cart,
        ...(restaurant ? { restaurant } : {}),
        placed_total_cents: claim.result_total_cents,
        overage_cents: claim.overage_cents,
      },
    },
    { now: () => at },
    questionKinds,
  );
}

function orderQuestionKind(
  name: OrderAsk,
  clock: { now(): Date },
): QuestionKind {
  return {
    name,
    answer: answerSchemas[name],
    personOnly: true,
    apply(scope, question, value, questionKinds): ApplyOutcome {
      const database = scopeDatabase(scope);
      const userId = question.user_id;
      if (userId === null) throw new Error("Order question has no owner");
      const stored = JSON.parse(question.answer_schema);
      const extras = cartExtras.parse(stored);
      const [intent] = selectOrderIntent(database, {
        user_id: userId,
        id: Number(question.subject_ref),
      });
      if (!intent) throw new Error("Order question has no intent");
      const cart = latestCart(database, userId, intent.id);
      if (
        intent.state !== "awaiting_confirm" ||
        !cart ||
        cart.cleared_at !== null ||
        cart.id !== extras.cart_id
      )
        return { status: "superseded" };
      const at = clock.now();
      const move = (event: IntentEvent, to: "claimable" | "cancelled") =>
        moveIntent(database, intent, {
          event,
          to,
          at: at.toISOString(),
          answeringQuestionId: question.id,
        });
      // The amount changed since the question was shown, so the person is asked again.
      const askAgain = (event: IntentEvent): ApplyOutcome => {
        moveIntent(database, intent, {
          event,
          to: "awaiting_confirm",
          at: at.toISOString(),
          answeringQuestionId: question.id,
        });
        askAboutOrder(
          database,
          intent,
          "order_over_limit",
          at,
          questionKinds,
          question.id,
        );
        return { status: "superseded" };
      };
      const { action } = answerSchemas[name].parse(value);
      if (action === "no" || action === "skip") {
        move("decline", "cancelled");
        return { status: "applied" };
      }
      const now = currentAmount(database, intent, cart);
      if (action === "yes") {
        if (!now.within) return askAgain("confirm_yes");
        move("confirm_yes", "claimable");
        return { status: "applied" };
      }
      const shown = overLimitExtras.parse(stored).out_of_pocket_cents;
      if (now.shortfall > shown) return askAgain("approve_once");
      const written = setCartAllowance(
        database,
        { approved_out_of_pocket_cents: shown },
        { user_id: userId, intent_id: intent.id, id: cart.id },
      );
      if (written.changes !== 1)
        throw new Error("Cart allowance was not stored");
      move("approve_once", "claimable");
      return { status: "applied" };
    },
  };
}

function uncertainQuestionKind(clock: { now(): Date }): QuestionKind {
  return {
    name: "order_uncertain",
    answer: uncertainAnswer,
    personOnly: true,
    apply(scope, question, value): ApplyOutcome {
      const database = scopeDatabase(scope);
      const userId = question.user_id;
      if (userId === null) throw new Error("Order question has no owner");
      const [intent] = selectOrderIntent(database, {
        user_id: userId,
        id: Number(question.subject_ref),
      });
      if (!intent) throw new Error("Order question has no intent");
      if (intent.state !== "uncertain") return { status: "superseded" };
      const choice = uncertainAnswer.parse(value);
      resolveUncertain(
        database,
        userId,
        {
          intent_id: intent.id,
          mutation_id: null,
          answeringQuestionId: question.id,
          ...(choice.action === "placed"
            ? { outcome: choice.action, total_cents: choice.total_cents }
            : { outcome: choice.action, total_cents: null }),
        },
        clock.now(),
      );
      return { status: "applied" };
    },
  };
}

export function planOrderQuestionKinds(clock: {
  now(): Date;
}): [string, QuestionKind][] {
  return [
    ...(["confirm_order", "order_over_limit"] as const).map(
      (name): [string, QuestionKind] => [name, orderQuestionKind(name, clock)],
    ),
    ["order_uncertain", uncertainQuestionKind(clock)],
  ];
}
