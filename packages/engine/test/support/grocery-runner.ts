import type { TestContext } from "node:test";
import { createGroceryService } from "../../src/grocery/flow.ts";
import { createGroceryClient } from "../../src/grocy/grocery.ts";
import { accessConfig } from "../auth-support.ts";
import { createPantryService, grocy, grocyFetch } from "./pantry-fake.ts";
import { disabledStock } from "./stock.ts";
import { twoUsers } from "./two-users.ts";

const linked = { ...grocy, publicUrl: "http://grocy/" };
export const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
export const rice = {
  food: {
    create: {
      name: "Example jasmine rice",
      serving_size: 45,
      serving_unit: "g",
      kcal: 160,
      carbs_g: 36,
      provenance: "label" as const,
      source: "Example package label",
    },
  },
  unit: { create: { name: "Serving", name_plural: "Servings" } },
  location: { create: { name: "Pantry" } },
  product: { create: { name: "Example rice" } },
  barcode: { code: "0001234567890", amount: 1 },
  amount: 2.5,
  purchased_date: "2026-01-01",
  best_before_date: "never",
  quantity_per_serving: 1,
};

/** Grocy rows answer exact `column=value` filters and grow on POST; every method is recorded. */
export async function setup(context: TestContext, barcodeQueries?: string[]) {
  const tables: Record<string, Record<string, unknown>[]> = {
    quantity_units: [],
    locations: [],
    products: [],
    product_barcodes: [],
    stock_log: [],
  };
  const routes = Object.fromEntries(
    Object.keys(tables).flatMap((table) => [
      [
        `/objects/${table}`,
        ({ search, body }: { search: URLSearchParams; body: unknown }) =>
          body
            ? {
                created_object_id: String(
                  (tables[table] ?? []).push({
                    active: 1,
                    ...(body as object),
                    id: (tables[table]?.length ?? 0) + 10,
                  }) + 9,
                ),
              }
            : (tables[table] ?? []).filter((row) =>
                search.getAll("query[]").every((filter) => {
                  const [column, value] = filter.split(/[=>]/);
                  return filter.includes(">")
                    ? Number(row[column ?? ""]) > Number(value)
                    : String(row[column ?? ""]) === value;
                }),
              ),
      ],
      [
        `/objects/${table}/:id`,
        ({ id }: { id: string }) =>
          tables[table]?.find((row) => row.id === Number(id)) ??
          Response.json({}, { status: 404 }),
      ],
    ]),
  );
  const grocyState = { version: "4.7.1", loseAdd: false, refreshes: 0 };
  const fake = grocyFetch({
    ...routes,
    "/system/info": () => ({ grocy_version: { Version: grocyState.version } }),
    "/stock/products/:id/add": ({
      id,
      body,
    }: {
      id: string;
      body: Record<string, unknown>;
    }) => {
      const row = {
        ...body,
        id: (tables.stock_log?.length ?? 0) + 42,
        product_id: Number(id),
        transaction_id: String((tables.stock_log?.length ?? 0) + 9000),
        undone: 0,
      };
      tables.stock_log?.push(row);
      if (grocyState.loseAdd) throw new Error("Response lost");
      return [row];
    },
    "/stock/transactions/:id": ({ id }: { id: string }) =>
      tables.stock_log?.filter((row) => row.transaction_id === id),
  });
  const methods: string[] = [];
  const wired: Record<string, object> = {};
  // The owner exists only after the app does, so services are wired in afterwards.
  const late = (name: string) =>
    new Proxy({} as never, {
      get: (_target, key) => Reflect.get(wired[name] ?? {}, key),
    });
  const harness = await twoUsers(context, "access", {
    pantry: late("pantry"),
    stock: disabledStock,
    grocery: late("grocery"),
    config: { ...accessConfig, grocy: linked },
  });
  const { database, admin } = harness;
  wired.pantry = createPantryService({
    database,
    config: linked,
    ownerId: admin.user.id,
    clock,
  });
  wired.grocery = createGroceryService({
    database,
    config: grocy,
    ownerId: admin.user.id,
    clock,
    refresh: async () => grocyState.refreshes++,
    client: createGroceryClient({
      config: grocy,
      ownerId: admin.user.id,
      fetch: (url, init) => {
        methods.push(init?.method ?? "GET");
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith("/product_barcodes"))
          barcodeQueries?.push(...parsed.searchParams.getAll("query[]"));
        return fake.fetch(url, init);
      },
    }),
  });
  const changes = () =>
    database.prepare("SELECT total_changes() AS count").get();
  return { ...harness, tables, methods, changes, fake, grocyState, wired };
}
