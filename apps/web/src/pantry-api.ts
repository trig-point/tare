import { z } from "zod";
import { ApiError, api } from "./api.ts";
import type { BarcodeScan } from "./barcode.ts";

const unit = z.object({
  id: z.number(),
  name: z.string(),
  name_plural: z.string().nullable(),
});
export const pantrySchema = z.object({
  state: z.enum(["disabled", "reset_required", "never_refreshed", "ready"]),
  generation: z.number().nullable(),
  last_success_at: z.string().nullable(),
  stale: z.boolean(),
  error: z.object({ reason: z.string() }).nullable(),
  products: z.array(
    z.object({
      product_id: z.number(),
      name: z.string(),
      amount: z.number(),
      stock_unit: unit,
    }),
  ),
  bindings: z.array(
    z.object({
      reference_kind: z.enum(["food", "source_food"]),
      reference_id: z.number(),
      name: z.string().nullable(),
      product_id: z.number(),
      quantity_per_serving: z.number(),
      status: z.string(),
    }),
  ),
  requested: z.array(
    z.object({
      product_id: z.number(),
      stock_unit_id: z.number(),
      pending: z.number(),
      sending: z.number(),
      uncertain: z.number(),
    }),
  ),
});
export type Pantry = z.infer<typeof pantrySchema>;
const productsSchema = z.object({
  state: z.enum(["disabled", "reset_required", "unavailable", "ready"]),
  generation: z.number().nullable(),
  products: z.array(
    z.object({
      product_id: z.number(),
      name: z.string(),
      amount: z.number(),
      stock_unit: unit,
    }),
  ),
});
export type PantryProducts = z.infer<typeof productsSchema>;

const stockTarget = z.object({
  id: z.number().int().positive(),
  name: z.string(),
});
const stockTargetsSchema = z.object({
  generation: z.number().int().positive(),
  units: z.array(stockTarget),
  locations: z.array(stockTarget),
});
export type StockTargets = z.infer<typeof stockTargetsSchema>;

export const readStockTargets = async (
  generation: number,
  signal?: AbortSignal,
) =>
  stockTargetsSchema.parse(
    await api(`/api/pantry/stock-targets/${generation}`, { signal }),
  );

const stockRequest = z.object({
  request_id: z.string(),
  state: z.enum([
    "pending",
    "sending",
    "uncertain",
    "rejected",
    "delivered",
    "cancelled",
    "abandoned",
  ]),
  current_number: z.number(),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
  frozen: z.object({
    product_id: z.number(),
    stock_unit_id: z.number(),
    quantity: z.number(),
  }),
  reference: z.object({ kind: z.string(), id: z.number() }),
  intake: z.object({ name: z.string().nullable() }).nullable(),
  prep_batch: z
    .object({
      batch_id: z.number(),
      recipe_name: z.string(),
      position: z.number(),
      food_name: z.string(),
    })
    .nullable(),
  edit_notice: z.object({ servings: z.number() }).nullable(),
  retry: z.object({
    eligible: z.boolean(),
    not_before: z.string().nullable(),
  }),
});
export type StockRequest = z.infer<typeof stockRequest>;
const requestsSchema = z.object({
  state: z.enum(["disabled", "ready", "reset_required"]),
  unresolved: z.array(stockRequest),
  history: z.array(stockRequest),
});
export type StockRequests = z.infer<typeof requestsSchema>;
export type Decision = "delivered" | "not_delivered_retry" | "abandoned";

const shoppingSchema = z.object({
  state: z.enum(["disabled", "unavailable", "ready"]),
  stores: z.array(
    z.object({
      store: z.object({ id: z.number(), name: z.string() }).nullable(),
      items: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          amount: z.number(),
          unit: z.string().nullable(),
          done: z.boolean(),
        }),
      ),
    }),
  ),
});
export type ShoppingList = z.infer<typeof shoppingSchema>;

export const pantryKey = (person: number) => ["pantry", person] as const;
export const requestsKey = (person: number) =>
  ["pantry_requests", person] as const;
export const linkKey = (person: number) => ["pantry_link", person] as const;
/** A connection reset bumps the generation, so the old Grocy's list is never shown for the new one. */
export const shoppingKey = (person: number, generation?: number | null) =>
  generation === undefined
    ? (["pantry_shopping", person] as const)
    : (["pantry_shopping", person, generation] as const);
export const productsKey = (person: number) =>
  ["pantry_products", person] as const;

export const readPantry = async (signal?: AbortSignal) =>
  pantrySchema.parse(await api("/api/pantry", { signal }));
export const readRequests = async (signal?: AbortSignal) =>
  requestsSchema.parse(await api("/api/pantry/requests", { signal }));
export const readProducts = async (signal?: AbortSignal) =>
  productsSchema.parse(await api("/api/pantry/products", { signal }));
/** Grocy adds below-minimum products before the list is read, so this is a POST. */
export const readShopping = async (signal?: AbortSignal) =>
  shoppingSchema.parse(
    await api("/api/pantry/shopping", { method: "POST", body: "{}", signal }),
  );
export const readLink = async (signal?: AbortSignal) =>
  z
    .object({ url: z.string().nullable() })
    .parse(await api("/api/pantry/link", { signal })).url;

const post = async (path: string, body: unknown) =>
  pantrySchema.parse(
    await api(path, { method: "POST", body: JSON.stringify(body) }),
  );
export const refreshPantry = () => post("/api/pantry/refresh", {});
export const resetPantry = () => post("/api/pantry/connection/reset", {});
export const saveBinding = (input: {
  reference_kind: "food" | "source_food";
  reference_id: number;
  product_id: number;
  stock_unit_id: number;
  quantity_per_serving: number;
  expected_generation: number;
}) => post("/api/pantry/bindings", input);
export const deleteBinding = async (kind: string, id: number) =>
  pantrySchema.parse(
    await api(`/api/pantry/bindings/${kind}/${id}`, { method: "DELETE" }),
  );

/** The caller keeps `mutation_id` for one chosen decision so a lost response can be resent safely. */
export const reconcile = async (input: {
  request_id: string;
  attempt_number: number;
  mutation_id: string;
  decision: Decision;
}) =>
  z.object({ resulting_state: z.string() }).parse(
    await api("/api/pantry/requests/reconcile", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  );

const messages: Record<string, string> = {
  pantry_retry_too_early: "Too early to retry",
  pantry_stale_attempt: "Request changed",
  pantry_request_not_actionable: "Request changed",
  pantry_request_in_flight: "Request is sending",
  pantry_connection_changed: "Connection changed",
  mutation_conflict: "Request changed",
  pantry_reset_required: "Reset the connection first",
  pantry_requests_unresolved: "Resolve open requests first",
  pantry_generation_changed: "Pantry changed",
  pantry_binding_conflict: "Remove the current binding first",
  pantry_product_missing: "Product not found",
  pantry_unit_changed: "Product unit changed",
  pantry_tare_weight: "Tare-weight products can’t be bound",
  food_not_found: "Food not found",
  pantry_disabled: "Pantry not set up",
};
export const failureText = (error: unknown) =>
  (error instanceof ApiError &&
    error.code &&
    Object.hasOwn(messages, error.code) &&
    messages[error.code]) ||
  "Couldn’t save";

const ordersPath = "/api/pantry/groceries/orders";
const orderKey = z.object({
  issuer: z.enum(["instacart", "doordash"]),
  source_order_id: z.string(),
});
export type GroceryOrderKey = z.infer<typeof orderKey>;
const orderIndex = z.object({
  orders: z.array(
    orderKey.extend({
      placed_at: z.string().nullable(),
      delivered_at: z.string().nullable(),
    }),
  ),
});
const target = z.union([
  z.object({ id: z.number() }),
  z.object({ name: z.string() }),
]);
const orderPlan = z.object({
  product: target,
  unit: target,
  location: target,
  amount: z.number(),
  purchased_date: z.string(),
  best_before_date: z.string(),
});
export type GroceryOrderPlan = z.infer<typeof orderPlan>;
const reconcileDecision = z.enum(["reopen", "mark_stocked", "ignore"]);
const orderLine = z.object({
  source_line_id: z.string(),
  name: z.string(),
  revision: z.number(),
  state: z.enum([
    "open",
    "held",
    "ignored",
    "frozen",
    "binding_pending",
    "needs_attention",
    "stocked",
  ]),
  match: z.enum([
    "mapped",
    "unmapped",
    "held",
    "ignored",
    "staged",
    "attached",
  ]),
  reason: z.string().nullable(),
  pending: z.boolean(),
  summary: orderPlan.optional(),
  reconcile: z.array(reconcileDecision).optional(),
});
export type GroceryOrderLine = z.infer<typeof orderLine>;
const orderDetails = z.object({
  revision: z.number(),
  lines: z.array(orderLine),
});
const orderPreview = z.object({
  snapshot_id: z.number().nullable(),
  snapshot_hash: z.string().nullable(),
  revision: z.number(),
  plans: z.array(
    z.object({ line_ids: z.array(z.string()), summary: orderPlan }),
  ),
  waiting: z.array(
    z.object({ source_line_id: z.string(), reason: z.string() }),
  ),
});
export type GroceryOrderPreview = z.infer<typeof orderPreview>;
export type GrocerySelection = GroceryOrderKey & {
  expected_revision: number;
  line_ids: string[];
};
type GroceryLineTarget = GroceryOrderKey & {
  expected_revision: number;
  source_line_id: string;
};
const orderPost = (suffix: string, body: unknown, signal?: AbortSignal) =>
  api(ordersPath + suffix, {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });

export const readGroceryOrders = async (signal?: AbortSignal) =>
  orderIndex.parse(await orderPost("/list", {}, signal)).orders;
export const readGroceryOrder = async (
  order: GroceryOrderKey,
  signal?: AbortSignal,
) => orderDetails.parse(await orderPost("/read", order, signal));
export const previewGroceryOrder = async (
  selection: GrocerySelection,
  signal?: AbortSignal,
) => orderPreview.parse(await orderPost("/preview", selection, signal));
export const confirmGroceryOrder = (
  selection: GrocerySelection,
  approval: { snapshot_id: number; snapshot_hash: string },
) => orderPost("/confirm", { ...selection, ...approval });
export const ignoreGroceryOrderLine = (line: GroceryLineTarget) =>
  orderPost("/lines/ignore", line);
export const scanGroceryOrderLine = (
  line: GroceryLineTarget,
  scan: BarcodeScan,
) =>
  orderPost("/lines/scan", {
    ...line,
    code: scan.value,
    format: scan.format === "unknown" ? undefined : scan.format,
  });

const reservedOrders = z.object({
  freezes: z.array(
    z.object({
      plans: z.array(
        z.object({
          runner_id: z.string(),
          line_ids: z.array(z.string()),
          request: z.object({ state: z.string() }).nullable(),
        }),
      ),
    }),
  ),
});
const reservedStatus = z.object({
  restore_nonce: z.string(),
  request: z
    .object({
      stopped: z.string().nullable(),
      candidates: z.object({ complete: z.boolean() }).nullable(),
    })
    .nullable(),
  recovery: z
    .object({
      abandon: z.boolean(),
      adopt: z
        .object({
          number: z.number(),
          kind: z.string(),
          transaction_id: z.string().nullable(),
        })
        .nullable(),
      purchases: z.array(
        z.object({
          id: z.number(),
          product_id: z.number(),
          transaction_id: z.string(),
          purchased_date: z.string().nullable(),
          amount: z.number(),
        }),
      ),
    })
    .optional(),
});
export const readReservedOrder = async (
  order: GroceryOrderKey,
  signal?: AbortSignal,
) => reservedOrders.parse(await orderPost("/reserved", order, signal));
export const readReservedGrocery = async (
  mutation_id: string,
  signal?: AbortSignal,
) =>
  reservedStatus.parse(
    await orderPost("/reserved/status", { mutation_id }, signal),
  );
const orderRecoveryTimeoutMs = 60_000;
type ReservedDecision = { mutation_id: string; request_mutation_id: string };
export const abandonReservedGrocery = (decision: ReservedDecision) =>
  orderPost(
    "/reserved/abandon",
    decision,
    AbortSignal.timeout(orderRecoveryTimeoutMs),
  );
export const adoptReservedGrocery = async (
  decision: ReservedDecision & { number: number; restore_nonce: string } & (
      | { object_id: number }
      | { transaction_id: string }
    ),
) => {
  const status = reservedStatus.parse(
    await orderPost(
      "/reserved/adopt",
      decision,
      AbortSignal.timeout(orderRecoveryTimeoutMs),
    ),
  );
  if (!status.request) throw new Error("Adoption incomplete");
  if (status.request.stopped) throw new ApiError(409, status.request.stopped);
};
export const reconcileGroceryOrderLine = (
  line: GroceryLineTarget & {
    expected_line_revision: number;
    decision: z.infer<typeof reconcileDecision>;
  },
) =>
  orderPost(
    "/lines/reconcile",
    line,
    AbortSignal.timeout(orderRecoveryTimeoutMs),
  );
