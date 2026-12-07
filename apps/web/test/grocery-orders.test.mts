import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  confirmGroceryOrder,
  type GroceryOrderLine,
  ignoreGroceryOrderLine,
  pantryKey,
  previewGroceryOrder,
  productsKey,
  reconcileGroceryOrderLine,
  scanGroceryOrderLine,
} from "../src/pantry-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { GroceryOrders, orderLineLabel, renderedApproval } = await import(
  "../src/grocery-orders.tsx"
);
const order = {
  issuer: "instacart",
  source_order_id: "example-order",
} as const;
const line = {
  source_line_id: "line-1",
  name: "Example beans",
  revision: 1,
  state: "open",
  match: "mapped",
  reason: null,
  pending: false,
  summary: {
    product: { name: "Tinned beans" },
    unit: { name: "tin" },
    location: { name: "Shelf" },
    amount: 3,
    purchased_date: "2026-01-01",
    best_before_date: "2027-01-01",
  },
} satisfies GroceryOrderLine;
const pending = {
  ...line,
  source_line_id: "line-2",
  name: "Example rice",
  match: "unmapped",
  summary: undefined,
  reason: "setup_needed",
  pending: true,
} satisfies GroceryOrderLine;

test("the order list and lines render the match, reason and stock summary", () => {
  const client = new QueryClient();
  client.setQueryData(
    ["grocery_orders", 1],
    [{ ...order, delivered_at: "2026-01-01" }],
  );
  client.setQueryData(["grocery_order", 1, order], {
    revision: 1,
    lines: [line, pending],
  });
  const markup = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(GroceryOrders, { person: 1, online: true, products: [] }),
    ),
  )
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  assert.match(markup, /Instacart.*example-order.*Example beans.*Matched/);
  assert.match(markup, /Tinned beans.*3 tin.*Shelf.*2026-01-01.*2027-01-01/);
  assert.match(
    markup,
    /Example rice.*Pending.*Setup needed.*Ignore.*Scan barcode/,
  );
});

test("line labels distinguish stale, pending, queued, stocked, needs attention and held", () => {
  assert.equal(orderLineLabel(pending), "Pending");
  assert.equal(orderLineLabel({ ...pending, reason: "setup_stale" }), "Stale");
  assert.deepEqual(
    (
      [
        "frozen",
        "binding_pending",
        "stocked",
        "needs_attention",
        "held",
      ] as const
    ).map((state) => orderLineLabel({ ...line, state })),
    ["Queued", "Stocked", "Stocked", "Needs attention", "Held"],
  );
});

test("confirm sends the rendered snapshot for the selected revision", async (context) => {
  const selection = { ...order, expected_revision: 2, line_ids: ["line-1"] };
  const snapshot = { snapshot_id: 8, snapshot_hash: "a".repeat(64) };
  const calls: unknown[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    (path: string, init: RequestInit) => {
      assert.equal(
        new Headers(init.headers).get("X-Requested-With"),
        "XMLHttpRequest",
      );
      calls.push([path.split("/").at(-1), JSON.parse(String(init.body))]);
      return Response.json({
        ...snapshot,
        revision: 2,
        plans: [],
        waiting: [],
      });
    },
  );
  const preview = await previewGroceryOrder(selection);
  assert.equal(
    renderedApproval({ ...selection, expected_revision: 3 }, preview),
    null,
  );
  assert.equal(renderedApproval(selection), null);
  const approval = renderedApproval(selection, preview);
  assert.ok(approval);
  await confirmGroceryOrder(selection, approval);
  assert.deepEqual(calls, [
    ["preview", selection],
    ["confirm", { ...selection, ...snapshot }],
  ]);
});

test("ignore and scan target the same line and revision", async (context) => {
  const target = { ...order, expected_revision: 1, source_line_id: "line-2" };
  const calls: unknown[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    (path: string, init: RequestInit) => {
      calls.push([path.split("/").at(-1), JSON.parse(String(init.body))]);
      return Response.json({});
    },
  );
  await ignoreGroceryOrderLine(target);
  await scanGroceryOrderLine(target, { value: "12345670", format: "ean_8" });
  assert.deepEqual(calls, [
    ["ignore", target],
    ["scan", { ...target, code: "12345670", format: "ean_8" }],
  ]);
});

test("scanning an unknown barcode format omits format", async (context) => {
  const target = { ...order, expected_revision: 1, source_line_id: "line-2" };
  const bodies: unknown[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    (_path: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({});
    },
  );

  await scanGroceryOrderLine(target, { value: "12345670", format: "unknown" });

  assert.deepEqual(bodies, [{ ...target, code: "12345670" }]);
});

function renderCachedOrder(client: QueryClient, orderLine: GroceryOrderLine) {
  client.setQueryData(["grocery_orders", 1], [order]);
  if (!client.getQueryData(["grocery_order", 1, order])) {
    client.setQueryData(["grocery_order", 1, order], {
      revision: 1,
      lines: [orderLine],
    });
  }
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(GroceryOrders, { person: 1, online: true, products: [] }),
    ),
  );
}

test("cancelling a preview aborts its fetch", async (context) => {
  const client = new QueryClient();
  const previewKey = ["grocery_order_preview"];
  let fetchSignal: AbortSignal | null | undefined;
  context.mock.method(
    globalThis,
    "fetch",
    (_path: string, init: RequestInit) => {
      fetchSignal = init.signal;
      void client.cancelQueries({ queryKey: previewKey });
      return Response.json({});
    },
  );

  renderCachedOrder(client, line);
  const preview = client.getQueryCache().findAll({ queryKey: previewKey })[0];
  assert.ok(preview);
  await assert.rejects(preview.fetch());
  assert.equal(fetchSignal?.aborted, true);
});

test("a failed poll keeps the cached order visible", async () => {
  const client = new QueryClient();
  renderCachedOrder(client, { ...line, state: "frozen" });
  await assert.rejects(
    client.fetchQuery({
      queryKey: ["grocery_order", 1, order],
      queryFn: () => Promise.reject(new Error("Poll failed")),
      retry: false,
    }),
    /Poll failed/,
  );

  const markup = renderCachedOrder(client, { ...line, state: "frozen" });
  assert.match(markup, /Example beans/);
  assert.match(markup, /Queued/);
  assert.doesNotMatch(markup, /Retry order/);
});

test("a lost confirm response invalidates pantry and products", async (context) => {
  const client = new QueryClient();
  const mutationOptions = context.mock.method(client, "defaultMutationOptions");
  context.mock.method(globalThis, "fetch", () =>
    Response.json({ revision: 1, lines: [] }),
  );
  const pantry = pantryKey(1);
  const products = productsKey(1);
  client.setQueryData(pantry, []);
  client.setQueryData(products, []);
  renderCachedOrder(client, line);

  const call = mutationOptions.mock.calls[0];
  assert.ok(call?.result);
  const mutation = client.getMutationCache().build(client, call.result);
  await mutation.execute({
    run: () => Promise.reject(new Error("Confirm response lost")),
    confirm: true,
  });

  assert.equal(client.getQueryState(pantry)?.isInvalidated, true);
  assert.equal(client.getQueryState(products)?.isInvalidated, true);
});

test("the tab offers the held-line decisions returned by the engine", async (context) => {
  const decisions = ["reopen", "mark_stocked", "ignore"] as const;
  const target = {
    ...order,
    source_line_id: line.source_line_id,
    expected_revision: 1,
    expected_line_revision: 2,
  };
  const markup = renderCachedOrder(new QueryClient(), {
    ...line,
    state: "held",
    revision: 2,
    reconcile: [...decisions],
  });
  assert.match(markup, /Reopen.*Mark stocked.*Ignore/);
  const reconcile = context.mock.method(
    globalThis,
    "fetch",
    (path: string, init: RequestInit) => {
      assert.equal(path, "/api/pantry/groceries/orders/lines/reconcile");
      assert.deepEqual(JSON.parse(String(init.body)), {
        ...target,
        decision: decisions[reconcile.mock.callCount()],
      });
      return Response.json({});
    },
  );
  for (const decision of decisions)
    await reconcileGroceryOrderLine({ ...target, decision });
  assert.equal(reconcile.mock.callCount(), 3);
});
