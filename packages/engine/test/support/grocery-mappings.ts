import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { loadConfig } from "../../src/config.ts";
import { createGroceryService } from "../../src/grocery/flow.ts";
import { createGroceryClient } from "../../src/grocy/grocery.ts";
import { accessConfig } from "../auth-support.ts";
import { createPantryService, grocy, grocyFetch } from "./pantry-fake.ts";
import { disabledStock } from "./stock.ts";
import { twoUsers } from "./two-users.ts";

export const storeKey = {
  kind: "store",
  issuer: "example-market",
  productId: "pack",
} as const;
export const raw = { kind: "barcode", code: "12345670" } as const;
export const canonical = { kind: "barcode", code: "00123456000070" } as const;
export const scan = { ...storeKey, packText: "two tins" };
const clock = { now: () => new Date("2026-01-01T00:00:00Z") };

export async function mappingHarness(
  context: TestContext,
  mode: "access" | "fallback" = "access",
  groceryOrderIssuers?: import("../../src/grocery/orders.ts").GroceryOrderIssuers,
  linkedFreeze?: boolean,
) {
  const late = <Service extends object>(read: () => Service) =>
    new Proxy({} as Service, {
      get: (_target, key) => Reflect.get(read(), key),
    });
  const config =
    mode === "access" ? accessConfig : loadConfig({ DATABASE_URL: ":memory:" });
  const harness = await twoUsers(context, mode, {
    config: { ...config, grocy },
    groceryOrderIssuers,
    linkedFreeze,
    pantry: late(() => pantry),
    grocery: late(() => grocery),
    stock: disabledStock,
  });
  const { database, admin } = harness;
  const userId = admin.user.id;
  const barcodeRows: Record<string, unknown>[] = [];
  let purchaseId = 41;
  const fake = grocyFetch({
    "/system/info": { grocy_version: { Version: "4.7.1" } },
    "/objects/quantity_units/:id": {
      id: 4,
      name: "Tin",
      name_plural: "Tins",
      active: 1,
    },
    "/objects/locations/:id": { id: 3, name: "Pantry", active: 1 },
    "/objects/products/:id": {
      id: 1,
      name: "Example beans",
      active: 1,
      location_id: 3,
      qu_id_stock: 4,
      qu_id_purchase: 4,
      qu_id_consume: 4,
      qu_id_price: 4,
      default_best_before_days: -1,
      min_stock_amount: 0,
      enable_tare_weight_handling: 0,
    },
    "/objects/stock_log": [],
    "/stock/products/:id/add": ({ body }: { body: object }) => [
      {
        ...body,
        id: ++purchaseId,
        product_id: 1,
        transaction_id: String(purchaseId),
        undone: 0,
      },
    ],
    "/objects/product_barcodes": ({
      body,
      search,
    }: {
      body: unknown;
      search: URLSearchParams;
    }) =>
      body
        ? { created_object_id: 11 }
        : barcodeRows.filter(
            (row) => search.get("query[]") === `barcode=${row.barcode}`,
          ),
  });
  const client = createGroceryClient({
    config: grocy,
    ownerId: userId,
    fetch: fake.fetch,
  });
  const grocery = createGroceryService({
    database,
    config: grocy,
    ownerId: userId,
    clock,
    client,
    refresh: async () => {},
  });
  const pantry = createPantryService({
    database,
    config: grocy,
    ownerId: userId,
    clock,
  });

  async function complete(
    barcode: { code: string; amount: number } | null = null,
    productId = 1,
  ) {
    const proposal = await grocery.propose(userId, {
      food: {
        create: {
          name: "Example beans",
          serving_size: 60,
          serving_unit: "g",
          kcal: 90,
          provenance: "label",
          source: "Example label",
        },
      },
      unit: { id: 4 },
      location: { id: 3 },
      product: { id: productId },
      barcode,
      amount: 2,
      purchased_date: "2026-01-01",
      best_before_date: "never",
      quantity_per_serving: 1,
    });
    assert.ok(proposal.plan);
    const requestMutationId = randomUUID();
    const completed = await grocery.execute(userId, {
      mutation_id: requestMutationId,
      plan: proposal.plan,
    });
    assert.equal(completed.request?.state, "completed");
    return {
      requestMutationId,
      key: storeKey,
      storeUnit: "pack",
      stockPerUnitMicros: 2_000_000,
      shelfLifeDays: 10,
      packText: scan.packText,
      barcodeAmount: null,
    };
  }
  return {
    ...harness,
    client,
    grocery,
    userId,
    complete,
    barcodeRows,
    hold: fake.hold,
    calls: fake.calls,
    routes: fake.routes,
  };
}
