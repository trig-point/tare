import { z } from "zod";
import {
  countVendorCall,
  unsafeVendorUrl,
  type VendorRequest,
} from "../sources/vendor-request.ts";
import type { GrocyConfig } from "./config.ts";

export const decimal = z
  .union([
    z.number(),
    z
      .string()
      .trim()
      .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/)
      .transform(Number),
  ])
  .pipe(z.number().finite());
export const identifier = decimal.pipe(z.number().int().positive());
export const flag = decimal.pipe(z.union([z.literal(0), z.literal(1)]));
export const grocyProductSchema = z.object({
  id: identifier,
  name: z.string().min(1),
  qu_id_stock: identifier,
  enable_tare_weight_handling: flag,
});
export const grocyCatalogSchema = z.array(
  z.object({
    id: identifier,
    name: z.string().min(1),
    qu_id_stock: identifier,
    active: flag,
  }),
);
export const grocyRecipesSchema = z.array(
  z.object({
    id: identifier,
    name: z.string().min(1),
    type: z.string(),
    desired_servings: decimal.nullable(),
  }),
);
// Amounts use the stock unit, except qu_id when only_check_single_unit_in_stock is 1.
export const grocyRecipePositionsSchema = z.array(
  z.object({
    recipe_id: identifier,
    recipe_pos_id: identifier,
    product_id: identifier,
    qu_id: identifier,
    recipe_amount: decimal,
    missing_amount: decimal,
    stock_amount: decimal,
    need_fulfilled: flag,
    only_check_single_unit_in_stock: flag,
    is_nested_recipe_pos: flag,
    child_recipe_id: identifier,
  }),
);
export const grocyFulfillmentSchema = z.array(
  z.object({
    recipe_id: identifier,
    need_fulfilled: flag,
    need_fulfilled_with_shopping_list: flag,
  }),
);
export const grocyUnitSchema = z.object({
  id: identifier,
  name: z.string().min(1),
  name_plural: z.string().nullable(),
});
export const groceryUnitSchema = grocyUnitSchema.extend({
  name: z.string(),
  active: flag,
});
export const groceryLocationSchema = z.object({
  id: identifier,
  name: z.string(),
  active: flag,
});
export const grocyStockSchema = z.array(
  z.object({
    product_id: identifier,
    amount: decimal,
    best_before_date: z.string().nullable(),
    product: grocyProductSchema,
  }),
);
export const grocyDetailsSchema = z.object({
  product: grocyProductSchema,
  quantity_unit_stock: grocyUnitSchema,
});
export const grocyBarcodesSchema = z.array(
  z.object({
    product_id: identifier,
    barcode: z.string().min(1),
    qu_id: identifier.nullable(),
    amount: decimal.nullable(),
  }),
);
export const grocyConversionsSchema = z.array(
  z.object({
    product_id: identifier.nullable(),
    from_qu_id: identifier,
    to_qu_id: identifier,
    factor: decimal.pipe(z.number().positive()),
  }),
);
export const grocyBookingsSchema = z
  .array(
    z.object({
      id: identifier,
      transaction_id: z.string().refine((value) => value.trim().length > 0),
      product_id: identifier,
      transaction_type: z.literal("consume"),
      amount: decimal.pipe(z.number().negative()),
    }),
  )
  .nonempty();
const grocyErrorSchema = z.object({ error_message: z.string().trim().min(1) });
// Grocy 4.7.1 StockService.php:367-370,419-423 throws these before writes.
// https://github.com/grocy/grocy/blob/v4.7.1/services/StockService.php#L365-L423
const refusedConsumeMessages = new Set([
  "Product does not exist or is inactive",
  "Amount to be consumed cannot be > current stock amount (if supplied, at the desired location)",
]);

export const grocyFailureReasons = [
  "disabled",
  "not_owner",
  "invalid_input",
  "unauthorized",
  "not_found",
  "http",
  "invalid_response",
  "transport",
  "timeout",
  "too_large",
  "unsupported_version",
] as const;
type Reason = (typeof grocyFailureReasons)[number];
export type GrocyFailure = {
  status: "failed" | "not_sent" | "rejected" | "uncertain";
  reason: Reason;
  httpStatus?: number;
};
export type GrocyResult<Value> =
  | { status: "ok" | "confirmed"; value: Value }
  | GrocyFailure;
export type GrocyDependencies = {
  config: GrocyConfig | null;
  ownerId: number | null;
  fetch?: typeof globalThis.fetch;
};
/** A body sent once (POST unless PUT); HTTP 400 with a refused message is a proven pre-write refusal. */
export type GrocyWrite = {
  body: unknown;
  refused: ReadonlySet<string>;
  method?: "PUT";
};

export function createGrocyTransport({
  config,
  ownerId,
  fetch: fetchRequest = globalThis.fetch,
}: GrocyDependencies) {
  function failure(
    status: GrocyFailure["status"],
    reason: Reason,
    httpStatus?: number,
  ): GrocyFailure | undefined {
    const candidate: GrocyFailure = {
      status,
      reason,
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
    if (!config?.apiKey || !JSON.stringify(candidate).includes(config.apiKey))
      return candidate;
    const fallback: GrocyFailure = { status, reason: "transport" };
    return JSON.stringify(fallback).includes(config.apiKey)
      ? undefined
      : fallback;
  }

  return async function request<Schema extends z.ZodType>(
    userId: number,
    path: string,
    schema: Schema,
    valid = true,
    write?: GrocyWrite,
    call?: VendorRequest,
  ): Promise<GrocyResult<z.output<Schema>> | undefined> {
    const before = write ? "not_sent" : "failed";
    const after = write ? "uncertain" : "failed";
    if (!config) return failure(before, "disabled");
    if (ownerId === null || userId !== ownerId)
      return failure(before, "not_owner");
    if (!valid) return failure(before, "invalid_input");
    if (call?.signal?.aborted) return failure(before, "transport");
    const controller = new AbortController();
    let dispatched = false;
    let reason: Reason = "transport";
    const timer = setTimeout(() => {
      reason = "timeout";
      controller.abort();
    }, 30_000);
    try {
      const url = new URL(`${config.url}${path}`);
      const payload = write && JSON.stringify(write.body);
      if (
        unsafeVendorUrl(url, call?.unsafeEgress, false) ||
        (payload && call?.unsafeEgress?.(payload))
      )
        return failure(before, "invalid_input");
      const init: RequestInit & { duplex?: "half" } = {
        method: write ? (write.method ?? "POST") : "GET",
        headers: {
          "GROCY-API-KEY": config.apiKey,
          "Content-Type": "application/json",
        },
        redirect: "manual",
        signal:
          !write && call?.signal
            ? AbortSignal.any([controller.signal, call.signal])
            : controller.signal,
        ...(write
          ? {
              duplex: "half",
              // A stream prevents Node fetch from replaying a write after HTTP 421.
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode(payload));
                  controller.close();
                },
              }),
            }
          : {}),
      };
      countVendorCall(call, "grocy");
      dispatched = true;
      const response = await fetchRequest(url.href, init);
      if (call?.signal?.aborted) {
        void response.body?.cancel().catch(() => undefined);
        return failure(after, "transport");
      }
      const httpStatus = response.status;
      const httpReason =
        httpStatus === 401 || httpStatus === 403
          ? "unauthorized"
          : httpStatus === 404
            ? "not_found"
            : "http";
      // Grocy answers PUT and its shopping list actions with an empty 204.
      if (httpStatus === 204) {
        const parsed = schema.safeParse(null);
        return parsed.success
          ? { status: write ? "confirmed" : "ok", value: parsed.data }
          : failure(after, "invalid_response", httpStatus);
      }
      const reader = response.body?.getReader();
      if (!reader)
        return failure(
          after,
          response.ok ? "invalid_response" : httpReason,
          httpStatus,
        );
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 1_000_000) {
            reason = "too_large";
            controller.abort();
            await reader.cancel();
            return failure(after, reason, httpStatus);
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      if (call?.signal?.aborted) return failure(after, "transport");
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return failure(
          after,
          response.ok ? "invalid_response" : httpReason,
          httpStatus,
        );
      }
      if (httpStatus < 200 || httpStatus >= 300) {
        const error = grocyErrorSchema.safeParse(body);
        const rejected =
          httpStatus === 400 &&
          error.success &&
          write?.refused.has(error.data.error_message);
        return failure(rejected ? "rejected" : after, httpReason, httpStatus);
      }
      const parsed = schema.safeParse(body);
      return parsed.success
        ? { status: write ? "confirmed" : "ok", value: parsed.data }
        : failure(after, "invalid_response", httpStatus);
    } catch {
      controller.abort();
      return failure(
        write ? (dispatched ? "uncertain" : "not_sent") : "failed",
        reason,
      );
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createGrocyClient(dependencies: GrocyDependencies) {
  const request = createGrocyTransport(dependencies);
  const productIdValid = (productId: number) =>
    Number.isSafeInteger(productId) && productId > 0;
  return {
    stock: (userId: number) => request(userId, "/stock", grocyStockSchema),
    product: (userId: number, productId: number) =>
      request(
        userId,
        `/stock/products/${productId}`,
        grocyDetailsSchema,
        productIdValid(productId),
      ),
    barcode: (userId: number, barcode: string, call?: VendorRequest) => {
      let segment: string;
      try {
        segment = encodeURIComponent(barcode);
      } catch {
        return request(userId, "", grocyDetailsSchema, false);
      }
      return request(
        userId,
        `/stock/products/by-barcode/${segment}`,
        grocyDetailsSchema,
        typeof barcode === "string" &&
          barcode.length > 0 &&
          barcode !== "." &&
          barcode !== "..",
        undefined,
        call,
      );
    },
    catalog: (userId: number) =>
      request(userId, "/objects/products", grocyCatalogSchema),
    barcodes: (userId: number) =>
      request(userId, "/objects/product_barcodes", grocyBarcodesSchema),
    units: (userId: number) =>
      request(userId, "/objects/quantity_units", z.array(grocyUnitSchema)),
    groceryUnits: (userId: number) =>
      request(
        userId,
        "/objects/quantity_units",
        z.array(groceryUnitSchema.extend({ name: grocyUnitSchema.shape.name })),
      ),
    locations: (userId: number) =>
      request(
        userId,
        "/objects/locations",
        z.array(
          groceryLocationSchema.extend({ name: grocyUnitSchema.shape.name }),
        ),
      ),
    conversions: (userId: number) =>
      request(
        userId,
        "/objects/quantity_unit_conversions_resolved",
        grocyConversionsSchema,
      ),
    recipes: (userId: number) =>
      request(userId, "/objects/recipes", grocyRecipesSchema),
    recipePositions: (userId: number) =>
      request(
        userId,
        "/objects/recipes_pos_resolved",
        grocyRecipePositionsSchema,
      ),
    fulfillment: (userId: number) =>
      request(userId, "/recipes/fulfillment", grocyFulfillmentSchema),
    consume: (userId: number, productId: number, amount: number) =>
      request(
        userId,
        `/stock/products/${productId}/consume`,
        grocyBookingsSchema.refine((bookings) => {
          const consumed = -bookings.reduce(
            (total, booking) => total + booking.amount,
            0,
          );
          return (
            Number.isFinite(consumed) &&
            bookings.every((booking) => booking.product_id === productId) &&
            Math.abs(consumed - amount) <=
              Number.EPSILON * Math.max(consumed, amount) * bookings.length
          );
        }),
        productIdValid(productId) && Number.isFinite(amount) && amount > 0,
        {
          body: {
            amount,
            transaction_type: "consume",
            exact_amount: true,
            allow_subproduct_substitution: false,
          },
          refused: refusedConsumeMessages,
        },
      ),
  };
}
