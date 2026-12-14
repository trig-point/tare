import { z } from "zod";
import type { VendorRequest } from "../sources/vendor-request.ts";
import {
  createGrocyTransport,
  decimal,
  flag,
  type GrocyDependencies,
  type GrocyResult,
  groceryLocationSchema,
  groceryUnitSchema,
  identifier,
} from "./client.ts";

/** The only Grocy release whose provisioning wire behaviour has been smoke-tested. */
export const supportedGrocyVersion = "4.7.1";
export const neverExpires = { defaultDays: -1, bestBeforeDate: "2999-12-31" };

const date = z.iso.date();
const transactionIdSchema = z.string().regex(/^[A-Za-z0-9]{1,64}$/);

export const groceryProductSchema = z.object({
  id: identifier,
  name: z.string(),
  active: flag,
  location_id: identifier,
  qu_id_stock: identifier,
  qu_id_purchase: identifier,
  qu_id_consume: identifier,
  qu_id_price: identifier,
  default_best_before_days: decimal.pipe(z.number().int()),
  min_stock_amount: decimal,
  enable_tare_weight_handling: flag,
});
export const groceryBarcodeSchema = z.object({
  id: identifier,
  product_id: identifier,
  barcode: z.string(),
  qu_id: identifier.nullable(),
  amount: decimal.nullable(),
});
export const groceryStockLogSchema = z.object({
  id: identifier,
  product_id: identifier,
  amount: decimal,
  best_before_date: date.nullable(),
  purchased_date: date.nullable(),
  transaction_id: transactionIdSchema,
  transaction_type: z.string(),
  location_id: identifier.nullable(),
  undone: flag,
});
export const shoppingProductSchema = z.object({
  id: identifier,
  name: z.string(),
  min_stock_amount: decimal,
  shopping_location_id: identifier.nullable(),
});
export const shoppingItemSchema = z.object({
  id: identifier,
  product_id: identifier.nullable(),
  note: z.string().nullable(),
  amount: decimal,
  qu_id: identifier.nullable(),
  done: flag,
  shopping_list_id: identifier,
});
/** Grocy's default shopping list, the one its UI opens. */
export const shoppingListId = 1;
export type GroceryProduct = z.output<typeof groceryProductSchema>;
export type GroceryStockLogRow = z.output<typeof groceryStockLogSchema>;

type Entity =
  | "quantity_units"
  | "locations"
  | "products"
  | "product_barcodes"
  | "shopping_locations";
const uniqueColumns: Record<Entity, string> = {
  quantity_units: "name",
  locations: "name",
  products: "name",
  product_barcodes: "barcode",
  shopping_locations: "name",
};

// Grocy parses each filter with an unanchored pattern and silently truncates the
// value at the first character outside it before an SQL equality match.
const filterValue = /^[A-Za-z\p{L}\p{M}0-9*_.$#^| -\\]+$/u;
export const findable = (value: unknown): value is string =>
  typeof value === "string" &&
  filterValue.test(value) &&
  value.trim() === value &&
  value.toLowerCase() !== "null" &&
  !/[<>]/.test(value);
const isId = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;
const isAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const isDate = (value: unknown) => date.safeParse(value).success;
const query = (filters: string[], order: string, limit: number) =>
  [
    ...filters.map((filter) => `query%5B%5D=${encodeURIComponent(filter)}`),
    `order=${encodeURIComponent(order)}`,
    `limit=${limit}`,
  ].join("&");

export type AddStock = {
  amount: number;
  best_before_date: string;
  purchased_date: string;
  location_id: number;
};
export type PurchaseReceipt = {
  transactionId: string;
  rows: GroceryStockLogRow[];
};

/** Every purchase row of one transaction, live, matching the confirmed add exactly. */
export function purchaseMatches(
  rows: GroceryStockLogRow[],
  productId: number,
  add: AddStock,
) {
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  return (
    rows.length > 0 &&
    isAmount(add.amount) &&
    Number.isFinite(total) &&
    rows.every(
      (row) =>
        row.amount > 0 &&
        row.transaction_id === rows[0]?.transaction_id &&
        row.product_id === productId &&
        row.transaction_type === "purchase" &&
        row.undone === 0 &&
        row.location_id === add.location_id &&
        row.best_before_date === add.best_before_date &&
        row.purchased_date === add.purchased_date,
    ) &&
    Math.abs(total - add.amount) <=
      Number.EPSILON * Math.max(total, add.amount) * rows.length
  );
}

/** Grocery provisioning calls; writes send once and never retry. */
export function createGroceryClient(dependencies: GrocyDependencies) {
  const request = createGrocyTransport(dependencies);
  const byId = <Row extends { id: number }>(
    userId: number,
    entity: Entity,
    schema: z.ZodType<Row>,
    id: number,
    call?: VendorRequest,
  ) =>
    request(
      userId,
      `/objects/${entity}/${id}`,
      schema.refine((row) => row.id === id),
      isId(id),
      undefined,
      call,
    );
  const findUnique = <Schema extends z.ZodType>(
    userId: number,
    entity: Entity,
    schema: Schema,
    value: string,
    call?: VendorRequest,
  ) =>
    request(
      userId,
      // Encoding runs only after validation; a lone surrogate would throw.
      findable(value)
        ? `/objects/${entity}?${query([`${uniqueColumns[entity]}=${value}`], "id:asc", 2)}`
        : "",
      z
        .array(schema)
        .max(1)
        .refine((rows) =>
          rows.every(
            (row) =>
              (row as Record<string, unknown>)[uniqueColumns[entity]] === value,
          ),
        ),
      findable(value),
      undefined,
      call,
    );
  const create = (
    userId: number,
    entity: Entity,
    body: Record<string, unknown>,
    valid: boolean,
    call?: VendorRequest,
  ) =>
    request(
      userId,
      `/objects/${entity}`,
      z
        .object({ created_object_id: identifier })
        .transform((receipt) => receipt.created_object_id),
      valid,
      {
        body,
        refused: new Set([
          `SQLSTATE[23000]: Integrity constraint violation: 19 UNIQUE constraint failed: ${entity}.${uniqueColumns[entity]}`,
        ]),
      },
      call,
    );

  const version = (userId: number, call?: VendorRequest) =>
    request(
      userId,
      "/system/info",
      z
        .object({ grocy_version: z.object({ Version: z.string() }) })
        .transform((info) => info.grocy_version.Version),
      true,
      undefined,
      call,
    );

  return {
    version,
    /** Call before every write that could be sent; a mismatch is not_sent. */
    async requireSupportedVersion(
      userId: number,
      call?: VendorRequest,
    ): Promise<GrocyResult<string> | undefined> {
      const result = await version(userId, call);
      if (result?.status !== "ok" || result.value === supportedGrocyVersion)
        return result;
      return { status: "not_sent", reason: "unsupported_version" };
    },
    unit: (userId: number, id: number, call?: VendorRequest) =>
      byId(userId, "quantity_units", groceryUnitSchema, id, call),
    location: (userId: number, id: number, call?: VendorRequest) =>
      byId(userId, "locations", groceryLocationSchema, id, call),
    product: (userId: number, id: number, call?: VendorRequest) =>
      byId(userId, "products", groceryProductSchema, id, call),
    barcode: (userId: number, id: number, call?: VendorRequest) =>
      byId(userId, "product_barcodes", groceryBarcodeSchema, id, call),
    unitNamed: (userId: number, name: string, call?: VendorRequest) =>
      findUnique(userId, "quantity_units", groceryUnitSchema, name, call),
    locationNamed: (userId: number, name: string, call?: VendorRequest) =>
      findUnique(userId, "locations", groceryLocationSchema, name, call),
    productNamed: (userId: number, name: string, call?: VendorRequest) =>
      findUnique(userId, "products", groceryProductSchema, name, call),
    /** At most `limit` products; one extra row means the list is longer than the bound. */
    productList: (userId: number, limit: number, call?: VendorRequest) =>
      request(
        userId,
        `/objects/products?${query([], "id:asc", limit + 1)}`,
        z
          .array(
            groceryProductSchema.pick({ id: true, name: true, active: true }),
          )
          .max(limit + 1),
        isId(limit),
        undefined,
        call,
      ),
    /** Exact raw text only; callers look up each padded form separately. */
    barcodeRows: (userId: number, barcode: string, call?: VendorRequest) =>
      findUnique(
        userId,
        "product_barcodes",
        groceryBarcodeSchema,
        barcode,
        call,
      ),
    /** Highest stock_log id for the product, or 0 when it has no rows. */
    stockLogMax: (userId: number, productId: number, call?: VendorRequest) =>
      request(
        userId,
        `/objects/stock_log?${query([`product_id=${productId}`], "id:desc", 1)}`,
        z
          .array(groceryStockLogSchema.pick({ id: true, product_id: true }))
          .max(1)
          .refine((rows) => rows.every((row) => row.product_id === productId))
          .transform((rows) => rows[0]?.id ?? 0),
        isId(productId),
        undefined,
        call,
      ),
    /** Purchase rows after a recorded maximum; complete is false when capped. */
    purchasesAfter: (
      userId: number,
      productId: number,
      afterId: number,
      limit: number,
    ) =>
      request(
        userId,
        `/objects/stock_log?${query(
          [
            `product_id=${productId}`,
            `id>${afterId}`,
            "transaction_type=purchase",
          ],
          "id:asc",
          limit + 1,
        )}`,
        z
          .array(groceryStockLogSchema)
          .max(limit + 1)
          .refine((rows) =>
            rows.every(
              (row, index) =>
                row.product_id === productId &&
                row.id > afterId &&
                row.transaction_type === "purchase" &&
                (index === 0 || row.id > (rows[index - 1]?.id ?? 0)),
            ),
          )
          .transform((rows) => ({
            rows: rows.slice(0, limit),
            complete: rows.length <= limit,
          })),
        isId(productId) &&
          Number.isSafeInteger(afterId) &&
          afterId >= 0 &&
          Number.isSafeInteger(limit) &&
          limit > 0 &&
          limit <= 100,
      ),
    purchaseByMarker: (userId: number, marker: string, call?: VendorRequest) =>
      request(
        userId,
        `/objects/stock_log?${query([`note=${marker}`, "transaction_type=purchase", "undone=0"], "id:asc", 2)}`,
        z
          .array(
            groceryStockLogSchema
              .pick({
                transaction_id: true,
                product_id: true,
                transaction_type: true,
                undone: true,
              })
              .extend({ note: z.literal(marker) })
              .refine(
                (row) =>
                  row.transaction_type === "purchase" && row.undone === 0,
              ),
          )
          .refine((rows) =>
            rows.every(
              (row) =>
                row.transaction_id === rows[0]?.transaction_id &&
                row.product_id === rows[0]?.product_id,
            ),
          )
          .transform((rows) =>
            rows.map(({ transaction_id, product_id }) => ({
              transaction_id,
              product_id,
            })),
          ),
        /^tare-[0-9a-f-]{36}$/.test(marker),
        undefined,
        call,
      ),
    /** All rows of one transaction, including undone ones. */
    transaction: (
      userId: number,
      transactionId: string,
      call?: VendorRequest,
    ) =>
      request(
        userId,
        transactionIdSchema.safeParse(transactionId).success
          ? `/stock/transactions/${transactionId}`
          : "",
        z
          .array(groceryStockLogSchema)
          .nonempty()
          .refine((rows) =>
            rows.every((row) => row.transaction_id === transactionId),
          ),
        transactionIdSchema.safeParse(transactionId).success,
        undefined,
        call,
      ),
    createUnit: (
      userId: number,
      unit: { name: string; name_plural: string },
      call?: VendorRequest,
    ) =>
      create(
        userId,
        "quantity_units",
        { name: unit.name, name_plural: unit.name_plural },
        findable(unit.name) && findable(unit.name_plural),
        call,
      ),
    createLocation: (
      userId: number,
      location: { name: string },
      call?: VendorRequest,
    ) =>
      create(
        userId,
        "locations",
        { name: location.name },
        findable(location.name),
        call,
      ),
    /** Purchase, consume and price units equal the stock unit; tare stays off. */
    createProduct: (
      userId: number,
      product: {
        name: string;
        location_id: number;
        qu_id_stock: number;
        default_best_before_days: number;
      },
      call?: VendorRequest,
    ) =>
      create(
        userId,
        "products",
        {
          name: product.name,
          location_id: product.location_id,
          qu_id_stock: product.qu_id_stock,
          qu_id_purchase: product.qu_id_stock,
          qu_id_consume: product.qu_id_stock,
          qu_id_price: product.qu_id_stock,
          default_best_before_days: product.default_best_before_days,
          min_stock_amount: 0,
          enable_tare_weight_handling: 0,
        },
        findable(product.name) &&
          isId(product.location_id) &&
          isId(product.qu_id_stock) &&
          Number.isSafeInteger(product.default_best_before_days) &&
          product.default_best_before_days >= -1,
        call,
      ),
    createBarcode: (
      userId: number,
      barcode: {
        product_id: number;
        barcode: string;
        qu_id: number;
        amount: number;
      },
      call?: VendorRequest,
    ) =>
      create(
        userId,
        "product_barcodes",
        {
          product_id: barcode.product_id,
          barcode: barcode.barcode,
          qu_id: barcode.qu_id,
          amount: barcode.amount,
        },
        findable(barcode.barcode) &&
          !/\s/.test(barcode.barcode) &&
          isId(barcode.product_id) &&
          isId(barcode.qu_id) &&
          isAmount(barcode.amount),
        call,
      ),
    shoppingProduct: (userId: number, id: number) =>
      byId(userId, "products", shoppingProductSchema, id),
    shoppingProducts: (userId: number) =>
      request(
        userId,
        "/objects/products",
        z.array(
          shoppingProductSchema.pick({
            id: true,
            name: true,
            shopping_location_id: true,
          }),
        ),
      ),
    /** Like shoppingProducts, with each product's minimum stock; reads only. */
    shoppingStockProducts: (userId: number) =>
      request(
        userId,
        "/objects/products",
        z.array(
          shoppingProductSchema
            .pick({
              id: true,
              name: true,
              min_stock_amount: true,
              shopping_location_id: true,
            })
            .extend(
              groceryProductSchema.pick({ active: true, qu_id_stock: true })
                .shape,
            ),
        ),
      ),
    units: (userId: number) =>
      request(
        userId,
        "/objects/quantity_units",
        z.array(groceryUnitSchema.omit({ active: true })),
      ),
    shoppingLocations: (userId: number) =>
      request(
        userId,
        "/objects/shopping_locations",
        z.array(groceryLocationSchema.pick({ id: true, name: true })),
      ),
    shoppingLocationNamed: (userId: number, name: string) =>
      findUnique(
        userId,
        "shopping_locations",
        groceryLocationSchema.pick({ id: true, name: true }),
        name,
      ),
    createShoppingLocation: (userId: number, name: string) =>
      create(userId, "shopping_locations", { name }, findable(name)),
    /** Grocy accepts any shopping_location_id, so callers pass one they just read. */
    setShopping: (
      userId: number,
      productId: number,
      fields: { min_stock_amount: number; shopping_location_id: number | null },
    ) =>
      request(
        userId,
        `/objects/products/${productId}`,
        z.null(),
        isId(productId) &&
          Number.isFinite(fields.min_stock_amount) &&
          fields.min_stock_amount >= 0 &&
          (fields.shopping_location_id === null ||
            isId(fields.shopping_location_id)),
        {
          method: "PUT",
          body: fields,
          refused: new Set(["Object not found"]),
        },
      ),
    /** Grocy 4.7.1 adds below-minimum products only through this call unless a user setting is on. */
    addMissingProducts: (userId: number) =>
      request(
        userId,
        "/stock/shoppinglist/add-missing-products",
        z.null(),
        true,
        {
          body: { list_id: shoppingListId },
          refused: new Set(["Shopping list does not exist"]),
        },
      ),
    shoppingList: (userId: number) =>
      request(
        userId,
        `/objects/shopping_list?${query([`shopping_list_id=${shoppingListId}`], "id:asc", 1001)}`,
        z
          .array(shoppingItemSchema)
          .max(1000)
          .refine((rows) =>
            rows.every((row) => row.shopping_list_id === shoppingListId),
          ),
      ),
    /**
     * Adds the amount in the product's stock unit as given; Grocy converts
     * nothing with tare off. Grocy 4.7.1 does not check location_id when a
     * best_before_date is sent, so callers verify the location first.
     */
    addStock: (
      userId: number,
      productId: number,
      add: AddStock & { note?: string },
      call?: VendorRequest,
    ) =>
      request(
        userId,
        `/stock/products/${productId}/add`,
        z
          .array(groceryStockLogSchema)
          .refine((rows) => purchaseMatches(rows, productId, add))
          .transform(
            (rows): PurchaseReceipt => ({
              transactionId: rows[0]?.transaction_id ?? "",
              rows,
            }),
          ),
        isId(productId) &&
          isAmount(add.amount) &&
          isDate(add.best_before_date) &&
          isDate(add.purchased_date) &&
          isId(add.location_id),
        {
          body: {
            amount: add.amount,
            best_before_date: add.best_before_date,
            purchased_date: add.purchased_date,
            location_id: add.location_id,
            transaction_type: "purchase",
            note: add.note,
          },
          // Grocy 4.7.1 StockService.php:118 throws this before any write.
          refused: new Set(["Product does not exist or is inactive"]),
        },
        call,
      ),
  };
}
