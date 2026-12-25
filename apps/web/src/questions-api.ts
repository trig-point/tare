import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, api } from "./api.ts";
import { refreshDays } from "./days-api.ts";
import { dayName } from "./goals-api.ts";
import { clientId } from "./outbox-store.ts";
import { planKey } from "./plan-api.ts";
import { historyKey } from "./profile-api.ts";
import { rangeText } from "./range-text.ts";
import { displayNumber, todayKey } from "./today-api.ts";

export const questionSchema = z.object({
  id: z.number(),
  kind: z.string(),
  subject_ref: z.string(),
  prompt: z.string(),
  answer_schema: z.record(z.string(), z.unknown()),
  created_at: z.string(),
});
export type Question = z.infer<typeof questionSchema>;
export type LabelValues = {
  kcal: string;
  protein_g: string;
  carbs_g: string;
  fat_g: string;
  fiber_g: string;
  source: string;
};
export const blankLabel: LabelValues = {
  kcal: "",
  protein_g: "",
  carbs_g: "",
  fat_g: "",
  fiber_g: "",
  source: "",
};

export const questionsKey = (person: number) => ["questions", person] as const;

export async function readQuestions(signal: AbortSignal) {
  return z
    .object({ questions: z.array(questionSchema) })
    .parse(await api("/api/questions", { signal })).questions;
}

export async function answerQuestion(id: number, answer: unknown) {
  return z
    .object({
      id: z.number(),
      status: z.literal("answered"),
      weight_logged: z.boolean().optional(),
    })
    .parse(
      await api("/api/questions/answer", {
        method: "POST",
        body: JSON.stringify({ id, answer }),
      }),
    );
}

export function labelAnswer(values: LabelValues) {
  const number = (value: string) => Number(value.trim());
  return {
    kcal: number(values.kcal),
    protein_g: number(values.protein_g),
    carbs_g: number(values.carbs_g),
    fat_g: number(values.fat_g),
    ...(values.fiber_g.trim() === ""
      ? {}
      : { fiber_g: number(values.fiber_g) }),
    source: values.source.trim(),
  };
}

// An advisory review accepts a bare confirmation; a blocking one needs corrections.
export function advisory(question: Question) {
  return question.answer_schema.mode === "advisory";
}

const approvalIds = new Map<number, string>();

/** Approve for a question; a week approval keeps one id until it is answered, so a retry after a lost reply replays. */
export function approveAnswer(question: Question): {
  action: "approve";
  mutation_id?: string;
} {
  if (question.kind !== "approve_week") return { action: "approve" as const };
  const mutation_id =
    approvalIds.get(question.id) ?? clientId(globalThis.crypto);
  approvalIds.set(question.id, mutation_id);
  return { action: "approve" as const, mutation_id };
}

export const forgetApproval = (id: number) => approvalIds.delete(id);

/** The week an approve_week question is about, as "Sun, Jan 4 to Sat, Jan 10". */
export function weekRange(question: Question) {
  const parsed = z.iso.date().safeParse(question.answer_schema.week_start);
  if (!parsed.success) return null;
  const last = new Date(
    Date.parse(`${parsed.data}T12:00:00Z`) + 6 * 86_400_000,
  );
  return `${dayName(parsed.data)} to ${dayName(last.toISOString().slice(0, 10))}`;
}

const lunchExtras = z.object({
  window_start: z.string(),
  window_end: z.string(),
  estimate_cents: z.number().int().nonnegative(),
  payer: z.string(),
});

/** The window, estimate and payer an order_lunch_today question was raised for, or null when the extras are unusable. */
export function lunchHint(question: Question) {
  const parsed = lunchExtras.safeParse(question.answer_schema);
  if (!parsed.success) return null;
  const { window_start, window_end, estimate_cents, payer } = parsed.data;
  return windowHint(window_start, window_end, estimate_cents, payer);
}

export const windowHint = (
  start: string,
  end: string,
  estimateCents: number,
  payer: string,
) => `${start} to ${end}, about ${formatCents(estimateCents)}, ${payer}`;

/** Whole cents as dollars text such as "12.50", built from integers so nothing rounds. */
export const dollarsText = (amount: number) =>
  `${Math.trunc(amount / 100)}.${String(amount % 100).padStart(2, "0")}`;
export const formatCents = (amount: number) => `$${dollarsText(amount)}`;

const maxPlacedCents = 1_000_000;

/** Typed dollars ("12", "12.5", "12.50") to whole cents, or null for blank, signed or three-decimal text. */
export function typedCents(text: string) {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}
/** Like typedCents, and also null above the placed-total bound. */
export function dollarsToCents(text: string) {
  const amount = typedCents(text);
  return amount !== null && amount <= maxPlacedCents ? amount : null;
}

const cents = z.number().int().nonnegative();
const measure = z.number().nonnegative().nullable();
const restaurantMeal = z.object({
  name: z.string(),
  item: z.string(),
  nutrition: z
    .object({
      kcal: z.number().nonnegative(),
      kcal_low: measure,
      kcal_high: measure,
      protein_g: measure,
      carbs_g: measure,
      fat_g: measure,
      provenance: z.enum(["measured", "published", "estimated"]),
    })
    .nullable(),
});
const provenanceLabels = {
  measured: "Measured",
  published: "Published",
  estimated: "Estimated",
};

/** One nutrition line: the total for several of a single line, else one serving. */
function mealNutrition(
  { item, nutrition }: z.infer<typeof restaurantMeal>,
  lines: readonly { quantity: string }[],
) {
  if (nutrition === null) return "Nutrition unknown";
  const [first] = lines;
  const several = lines.length > 1;
  const quantity = first?.quantity.trim() ?? "";
  const count = !several && /^\d+$/.test(quantity) ? Number(quantity) : 1;
  const times = Math.max(count, 1);
  const amount = (value: number) => displayNumber(value * times);
  const { kcal, kcal_low, kcal_high, protein_g, carbs_g, fat_g } = nutrition;
  const bounds = rangeText(kcal_low, kcal_high, amount);
  const range = bounds === null ? "" : ` (${bounds})`;
  const macros = (
    [
      [protein_g, "protein"],
      [carbs_g, "carbs"],
      [fat_g, "fat"],
    ] as const
  ).flatMap(([value, label]) =>
    value === null ? [] : [`${amount(value)} g ${label}`],
  );
  const values = [`${amount(kcal)} kcal${range}`, ...macros].join(", ");
  const scope = several ? " each" : times > 1 ? ` for ${times}` : "";
  const subject = several ? `${item}: ` : "";
  return `${subject}${values}${scope}. ${provenanceLabels[nutrition.provenance]}`;
}

const unmatchedWords = {
  no_match: "no match",
  several_matches: "several matches",
  size_unclear: "size unclear",
  pack_too_large: "pack too large",
  sold_by_weight: "sold by weight",
  refused_by_store: "store refused",
};

const orderBase = {
  intent_id: z.number().int(),
  // Absent for a cart with no restaurant item and on a question stored before it was sent.
  restaurant: restaurantMeal.optional(),
  purpose: z.enum(["lunch", "groceries"]),
  delivery: z.string(),
  cart: z.object({
    items: z.array(
      z.object({ name: z.string(), quantity: z.string(), price_cents: cents }),
    ),
    // Absent on a question stored before carts listed them.
    unmatched_lines: z
      .array(
        z.object({
          name: z.string(),
          quantity: z.string(),
          reason: z.enum(
            Object.keys(unmatchedWords) as (keyof typeof unmatchedWords)[],
          ),
        }),
      )
      .optional(),
    subtotal_cents: cents,
    tip_cents: cents,
    total_cents: cents,
    over_limit_reason: z.string().nullable(),
    // Absent on a question stored before carts carried a distance.
    distance_miles: z.number().nullish(),
    weather_extra_cents: z.number().int().nullish(),
  }),
};
const orderExtras = {
  confirm_order: z.object({ ...orderBase, cart_id: z.number().int() }),
  order_over_limit: z.object({
    ...orderBase,
    cart_id: z.number().int(),
    out_of_pocket_cents: cents,
  }),
  order_uncertain: z.object({
    ...orderBase,
    placed_total_cents: cents.nullable(),
    overage_cents: cents.nullable(),
  }),
};
type OrderExtras = z.infer<(typeof orderExtras)[keyof typeof orderExtras]>;
const orderKind = (kind: string): kind is keyof typeof orderExtras =>
  kind in orderExtras;

/** What the card shows for an order question, or null when its extras are unusable and the cart cannot be shown. */
export function orderView(question: Question) {
  if (!orderKind(question.kind)) return null;
  const schema: z.ZodType<OrderExtras> = orderExtras[question.kind];
  const parsed = schema.safeParse(question.answer_schema);
  if (!parsed.success) return null;
  const extras = parsed.data;
  const { cart } = extras;
  const distance =
    cart.distance_miles == null
      ? "distance unknown"
      : `${cart.distance_miles.toFixed(1)} mi`;
  const facts = [
    `Total ${formatCents(cart.total_cents)}, tip ${formatCents(cart.tip_cents)} (${distance})`,
    ...(cart.weather_extra_cents
      ? [
          `Tip includes ${formatCents(cart.weather_extra_cents)} for bad weather`,
        ]
      : []),
    `Deliver to ${extras.delivery}`,
    // An uncertain order was already sent, so there is nothing to select.
    ...(extras.delivery === "home" && question.kind !== "order_uncertain"
      ? ["Select the home address in DoorDash"]
      : []),
  ];
  if ("out_of_pocket_cents" in extras) {
    facts.push(`Your own money ${formatCents(extras.out_of_pocket_cents)}`);
    if (cart.over_limit_reason) facts.push(cart.over_limit_reason);
  }
  if ("placed_total_cents" in extras) {
    const { placed_total_cents, overage_cents } = extras;
    facts.push(
      placed_total_cents === null
        ? "Placed total unknown"
        : `Placed total ${formatCents(placed_total_cents)}`,
    );
    if (overage_cents !== null)
      facts.push(`Over by ${formatCents(overage_cents)}`);
  }
  return {
    intentId: extras.intent_id,
    restaurant: extras.restaurant?.name ?? null,
    nutrition: extras.restaurant
      ? mealNutrition(extras.restaurant, cart.items)
      : null,
    lines: cart.items.map(
      (item) =>
        `${item.quantity} x ${item.name}, ${formatCents(item.price_cents)}`,
    ),
    unmatched: (cart.unmatched_lines ?? []).map(
      (line) =>
        `${line.name} (${line.quantity}), ${unmatchedWords[line.reason]}`,
    ),
    facts,
    totalCents: cart.total_cents,
    placedCents:
      "placed_total_cents" in extras ? extras.placed_total_cents : null,
  };
}

/** The buttons for an order question. Yes and Approve once need the cart on screen; the others never do. */
export function orderChoices(question: Question): [string, unknown][] {
  const shown = orderView(question) !== null;
  if (question.kind === "confirm_order")
    return [
      ...(shown ? [["Yes", { action: "yes" }] as [string, unknown]] : []),
      ["No", { action: "no" }],
    ];
  if (question.kind === "order_over_limit")
    return [
      ...(shown
        ? [["Approve once", { action: "approve_once" }] as [string, unknown]]
        : []),
      ["Skip", { action: "skip" }],
    ];
  return [
    ["Not placed", { action: "not_placed" }],
    ["Abandoned", { action: "abandoned" }],
  ];
}

/** True when the answer closed an order, lunch or freeze question. Other kinds throw the same code and stay open. */
export const answerSuperseded = (question: Question, error: unknown) =>
  answerNotice(question, error) !== null &&
  error instanceof ApiError &&
  error.code === "order_superseded";

const noticeKinds = [
  "order_lunch_today",
  "freeze_container",
  "sign_off_day",
  "payer_card_missing",
  ...Object.keys(orderExtras),
];

/** Shown on the screen after an order answer, because the question leaves the deck once it closes. */
export function answerNotice(question: Question, error: unknown) {
  if (
    !noticeKinds.includes(question.kind) ||
    !(error instanceof ApiError) ||
    error.status !== 409
  )
    return null;
  if (error.code === "order_superseded")
    return question.kind === "order_lunch_today"
      ? "Plan kept"
      : question.kind === "freeze_container"
        ? "No longer needed"
        : question.kind === "sign_off_day"
          ? "Day changed"
          : question.kind === "payer_card_missing"
            ? "Card choice changed"
            : "Order changed";
  if (error.code === "already_answered") return "Question closed";
  return null;
}

// The engine puts a recipe's slot, inputs and per-container nutrition here.
export function questionDetails(question: Question) {
  return z.array(z.string()).catch([]).parse(question.answer_schema.details);
}

const lateTarget = z.object({
  target: z.object({ type: z.enum(["new", "existing"]) }),
});

// The engine accepts a late list only into a new order; an existing one can only be ignored.
export function lateTargetIsNew(question: Question) {
  const parsed = lateTarget.safeParse(question.answer_schema);
  return parsed.success && parsed.data.target.type === "new";
}

export async function refreshAnswered(
  client: QueryClient,
  person: number,
  diaryChanged = false,
  daysChanged = false,
) {
  await Promise.all([
    client.invalidateQueries({ queryKey: questionsKey(person) }),
    client.invalidateQueries({ queryKey: ["search_foods", person] }),
    client.invalidateQueries({ queryKey: planKey(person) }),
    ...(daysChanged ? [refreshDays(client, person)] : []),
    ...(diaryChanged
      ? [
          client.invalidateQueries({ queryKey: todayKey(person) }),
          client.invalidateQueries({ queryKey: historyKey(person) }),
        ]
      : []),
  ]);
}
