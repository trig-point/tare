import type { TestContext } from "node:test";
import { budgetAdapters } from "../../src/agent/budget.ts";
import type { ToolContext } from "../../src/agent/tools.ts";
import type { Config } from "../../src/config.ts";
import { readGroceryBatch } from "../../src/grocery/batch-store.ts";
import { createGroceryService } from "../../src/grocery/flow.ts";
import { createGrocyClient } from "../../src/grocy/client.ts";
import { createGroceryClient } from "../../src/grocy/grocery.ts";
import { createOffAdapter } from "../../src/sources/off.ts";
import { createUsdaAdapter } from "../../src/sources/usda.ts";
import * as auth from "../auth-support.ts";
import { createPantryService, grocy, grocyFetch, json } from "./pantry-fake.ts";
import { disabledStock } from "./stock.ts";
import { twoUsers } from "./two-users.ts";

const batchPath = "/api/pantry/groceries/batch/draft";
type Draft = {
  id: number;
  revision: number;
  lines: { revision: number }[];
};

/** An owner with a Pantry connection and a one-line batch named "Example oat drink". */
export async function agentHarness(
  context: TestContext,
  agentModel: Config["agentModel"] = null,
) {
  const clockState = { now: auth.issuedAt.getTime() };
  const clock = { now: () => new Date(clockState.now) };
  const config = {
    ...auth.accessConfig,
    identity: { mode: "fallback" as const },
    grocy,
    agentModel,
  };
  const lookup = {
    usda: createUsdaAdapter({ usdaApiKey: "fixture-key" }, { fetch }),
    off: createOffAdapter({ userAgent: "Tare/1.0 (example@example.com)" }),
  };
  const late = <Value extends object>(get: () => Value) =>
    new Proxy({} as Value, { get: (_target, key) => Reflect.get(get(), key) });
  const harness = await twoUsers(context, "fallback", {
    config,
    clock,
    lookup,
    stock: disabledStock,
    pantry: late(() => pantry),
    grocery: late(() => grocery),
  });
  const { database, admin } = harness;
  const options = { database, config: grocy, ownerId: admin.user.id, clock };
  const vendor = grocyFetch({
    "/system/info": { grocy_version: { Version: "4.7.1" } },
    "/objects/quantity_units/1": {
      id: 1,
      name: "g",
      name_plural: "g",
      active: 1,
    },
    "/objects/locations/1": { id: 1, name: "Shelf", active: 1 },
    "/objects/products": [],
    "/objects/product_barcodes": [],
  });
  const pantry = createPantryService({
    ...options,
    client: createGrocyClient({ ...options, fetch: vendor.fetch }),
  });
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient({ ...options, fetch: vendor.fetch }),
    refresh: async () => {},
  });
  const draft = async (body: object) => {
    const { body: result } = await json(admin, batchPath, body);
    if (!result.batch) throw new Error(JSON.stringify(result));
    return result.batch as Draft;
  };
  await draft({
    batch_id: null,
    batch_revision: null,
    line: null,
    line_revision: null,
    fields: { name: "Example oat drink" },
  });
  const readBatch = () =>
    readGroceryBatch(database, {
      userId: admin.user.id,
      config: grocy,
      clock,
    }).batch;
  return {
    ...harness,
    lookup,
    clockState,
    readBatch,
    read: () => readBatch()?.lines,
    /** A browser write; a null line adds a new one. */
    add: async (fields: object, line: number | null = 1) => {
      const current = readBatch();
      await draft({
        batch_id: current?.id ?? null,
        batch_revision: current?.revision ?? null,
        line,
        line_revision:
          line === null ? null : (current?.lines[line - 1]?.revision ?? null),
        fields,
      });
    },
    /** What the turn builds; call after mocking adapters, since the budget copies them. */
    toolContext(grocyRoutes: Parameters<typeof grocyFetch>[0] = {}) {
      const owner = { userId: admin.user.id, config: grocy };
      return {
        deps: {
          database,
          config,
          clock,
          dummyHash: auth.dummyHash,
          verifyPassword: async () => false,
          lookup: budgetAdapters(lookup),
          stock: disabledStock,
          pantry,
          grocery,
          signInLimiter: { waiting: 0 },
        },
        identity: { person: admin.user, credential: "session" as const },
        owner,
        grocery: createGroceryClient({
          ...options,
          fetch: grocyFetch(grocyRoutes).fetch,
        }),
        call: {
          signal: new AbortController().signal,
          vendorCalls: {},
          unsafeEgress: () => false,
        },
        progress: new Set<number>(),
      } satisfies ToolContext;
    },
  };
}
