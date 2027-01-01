import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { batchResponse } from "../../../packages/engine/src/grocery/batch-operations.ts";
import { createEgressPredicate } from "../../../packages/engine/src/pantry/egress.ts";
import {
  changeGroceryBatch,
  type GroceryBatch,
  type GroceryRecovery,
  groceryBatchKey,
  photoGroceryBatch,
  readGroceryBatch,
  recoverGroceryLine,
} from "../src/grocery-batch-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const {
  GroceryBatchCard,
  GroceryBatchSection,
  currentPhotoLine,
  mutationMessage,
} = await import("../src/grocery-batch.tsx");
const { purchaseFields } = await import("../src/grocery-batch-draft.tsx");
const { RecoveryControls } = await import("../src/grocery-batch-recovery.tsx");
const line = {
  number: 1,
  revision: 1,
  state: "draft",
  lifecycle: "ready",
  eligible: true,
  restore_hold: 0,
  blockers: [] as string[],
  purchased_date: "2026-01-01",
  draft: { name: "synthetic-vendor-key" },
  provenance: {},
  barcode_format: null,
} as const;
const batch = {
  id: 1,
  revision: 1,
  connection: "current",
  withheld: false,
  lines: [line],
} satisfies GroceryBatch;

test("a label photo cannot use a changed or removed draft line", () => {
  const selected = { batchId: batch.id, line };
  assert.equal(currentPhotoLine(batch, selected), line);
  assert.equal(currentPhotoLine({ ...batch, id: 2 }, selected), null);
  assert.equal(currentPhotoLine({ ...batch, lines: [] }, selected), null);
  assert.equal(
    currentPhotoLine(
      { ...batch, revision: 2, lines: [{ ...line, revision: 2 }] },
      selected,
    ),
    null,
  );
});
const catalogProduct = {
  product_id: 7,
  name: "Catalog oats",
  amount: 2,
  stock_unit: { id: 8, name: "bag", name_plural: "bags" },
};
const stock = {
  unit: { create: { name: "box", name_plural: "boxes" } },
  product: { create: { name: "Old oats" } },
  location: { create: { name: "Shelf" } },
  stock_unit: "box",
  binding: null,
};
const render = (
  batch: GroceryBatch | null,
  products = [catalogProduct],
  recoveryNotice?: GroceryRecovery,
) =>
  renderToStaticMarkup(
    createElement(GroceryBatchCard, {
      batch,
      products,
      disabled: false,
      busy: false,
      complete: false,
      recoveryNotice,
      error: null,
      change: () => {},
      run: () => {},
    }),
  );

test("all batch mutations send the browser request header", async (context) => {
  context.mock.method(
    globalThis,
    "fetch",
    (_path: string, init: RequestInit) => {
      assert.equal(init.method, "POST");
      assert.equal(
        new Headers(init.headers).get("X-Requested-With"),
        "XMLHttpRequest",
      );
      return Response.json({ batch });
    },
  );
  const actions = [
    "draft",
    "remove",
    "scan",
    "pick",
    "label",
    "nutrients",
    "stock-unit",
    "confirm",
    "run",
  ] as const;
  for (const action of actions)
    assert.equal((await changeGroceryBatch(action, batch, line))?.id, batch.id);
});

test("confirmation waits for every line and the card shows line states", () => {
  const incomplete = {
    ...line,
    number: 2,
    eligible: false,
    lifecycle: "unresolved",
  } as const;
  const markup = render({ ...batch, lines: [...batch.lines, incomplete] });
  assert.match(markup, />Ready</);
  assert.match(markup, />Needs details</);
  const confirmDisabled = (html: string) => {
    const [beforeLabel, afterLabel] = html.split(">Confirm batch</button>");
    assert.ok(afterLabel !== undefined, "missing Confirm batch button");
    const attributes = beforeLabel?.split("<button ").at(-1);
    return attributes?.includes(' disabled=""');
  };
  assert.equal(confirmDisabled(markup), true);
  assert.equal(confirmDisabled(render(batch)), false);
});

test("the grocery card offers receipt and line label photos", () => {
  assert.match(render(null), /Receipt photo/);
  assert.match(render(batch), /Label photo/);
  assert.match(render(batch), /synthetic-vendor-key/);
});

test("receipt photos can start a batch and label photos select a line", async (context) => {
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", (url: string) => {
    requests.push(url);
    return Response.json({ batch });
  });
  const image = new Blob(["image"], { type: "image/png" });
  assert.equal(
    (await photoGroceryBatch("receipt", null, null, image))?.id,
    batch.id,
  );
  await photoGroceryBatch("label", batch, line, image);
  assert.deepEqual(requests, [
    "/api/pantry/groceries/batch/photo/receipt",
    "/api/pantry/groceries/batch/photo/label?batch_id=1&batch_revision=1&line=1&line_revision=1",
  ]);
});

test("the browser card hides text refused by the server egress predicate", async (context) => {
  const unsafe = line.draft.name;
  assert.match(render(batch), /synthetic-vendor-key/);
  context.mock.method(globalThis, "fetch", () =>
    Response.json(batchResponse({ batch }, createEgressPredicate(unsafe))),
  );
  const markup = render(await readGroceryBatch());
  assert.match(markup, /Grocery details withheld/);
  assert.doesNotMatch(markup, /synthetic-vendor-key/);
});

test("blank best before clears the date unless No expiry is checked", () => {
  const data = new FormData();
  data.set("best_before_date", "");
  assert.equal(purchaseFields(data, stock)?.best_before_date, null);
  data.set("never", "on");
  assert.equal(purchaseFields(data, stock)?.best_before_date, "never");
});

test("draft stock targets can be edited, picked from the catalog, or removed", () => {
  const markup = render({
    ...batch,
    lines: [{ ...line, draft: { stock_intent: stock } }],
  });
  for (const saved of ["box", "boxes", "Shelf"])
    assert.ok(markup.includes(`value="${saved}"`));
  assert.match(markup, /Catalog oats \(bag\)/);
  assert.match(markup, />Remove item</);
  const data = new FormData();
  for (const [name, value] of Object.entries({
    name: "Renamed oats",
    unit: "tin",
    plural: "tins",
    location: "Cupboard",
  }))
    data.set(name, value);
  assert.deepEqual(purchaseFields(data, stock)?.stock_intent, {
    ...stock,
    product: { create: { name: "Renamed oats" } },
    stock_unit: "tin",
    unit: { create: { name: "tin", name_plural: "tins" } },
    location: { create: { name: "Cupboard" } },
  });
  const picked = purchaseFields(data, stock, catalogProduct, 7)?.stock_intent;
  assert.ok(picked);
  assert.deepEqual(
    [picked.product, picked.unit, picked.stock_unit],
    [{ id: 7 }, { id: 8 }, "bag"],
  );
  const saved = { ...picked, stock_unit: "bag", location: { id: 9 } };
  assert.deepEqual(purchaseFields(data, saved)?.stock_intent, saved);
});

test("purchase details offer existing unit and location IDs", () => {
  const unit = { id: 8, name: "bag" };
  const location = { id: 9, name: "Cupboard" };
  const markup = renderToStaticMarkup(
    createElement(GroceryBatchCard, {
      batch: { ...batch, lines: [{ ...line, draft: { stock_intent: stock } }] },
      targets: { units: [unit], locations: [location] },
      disabled: false,
      busy: false,
      complete: false,
      error: null,
      change: () => {},
      run: () => {},
    }),
  );
  assert.match(markup, /<option value="8">bag<\/option>/);
  assert.match(markup, /<option value="9">Cupboard<\/option>/);
  const picked = purchaseFields(new FormData(), stock, undefined, undefined, {
    unit,
    location,
  })?.stock_intent;
  assert.deepEqual(
    [picked?.unit, picked?.stock_unit, picked?.location],
    [{ id: 8 }, "bag", { id: 9 }],
  );
});

test("stock confirmation waits for the purchased amount and names the amount and unit", () => {
  const draft = { ...line, draft: { amount: 2, stock_intent: stock } };
  const unit = "stock_unit_needs_confirmation";
  const withBlockers = (...blockers: string[]) =>
    render({ ...batch, lines: [{ ...draft, blockers }] });
  assert.doesNotMatch(
    withBlockers(unit, "amount_needs_confirmation"),
    />Confirm 2 box</,
  );
  assert.match(withBlockers(unit), />Confirm 2 box</);
});

test("the draft explains blockers and marks the receipt inputs", async (context) => {
  const withReceipt = {
    ...line,
    provenance: { amount: "suggestion" },
    blockers: ["serving_quantity_needs_confirmation"],
    draft: { amount: 2 },
  };
  context.mock.method(globalThis, "fetch", () =>
    Response.json({ batch: { ...batch, lines: [withReceipt] } }),
  );
  const markup = render(await readGroceryBatch());
  assert.match(markup, />Confirm stock units per serving</);
  assert.match(markup, /Purchased quantity<span[^>]*>From receipt<\/span>/);
  assert.equal(markup.split("From receipt").length, 2);
});

test("an executing line can resume through Add to pantry unless held", () => {
  const executing = { ...line, state: "executing" as const };
  assert.match(render({ ...batch, lines: [executing] }), />Add to pantry</);
  assert.doesNotMatch(
    render({ ...batch, lines: [{ ...executing, restore_hold: 1 }] }),
    />Add to pantry</,
  );
});

test("purchase save refuses a pending product absent from the catalog", () => {
  const data = new FormData();
  assert.equal(purchaseFields(data, stock, undefined, 7), null);
  assert.deepEqual(
    purchaseFields(data, stock, catalogProduct, 7)?.stock_intent.product,
    { id: 7 },
  );
});

test("changing the pantry product clears the old binding", () => {
  const saved = { ...stock, product: { id: 4 }, binding: "old-binding" };
  assert.equal(
    purchaseFields(new FormData(), saved, catalogProduct, 7)?.stock_intent
      .binding,
    null,
  );
});

test("a saved product can be replaced with a new product", () => {
  const saved = { ...stock, product: { id: 7 } };
  const data = new FormData();
  data.set("name", "New oats");
  assert.match(
    render({ ...batch, lines: [{ ...line, draft: { stock_intent: saved } }] }),
    />Create a product</,
  );
  assert.deepEqual(
    purchaseFields(data, saved, undefined, "create")?.stock_intent.product,
    { create: { name: "New oats" } },
  );
});

test("a timed-out mutation rejects so the card can refetch and retry", async (context) => {
  const reason = new DOMException("Test deadline", "TimeoutError");
  const deadline = context.mock.method(AbortSignal, "timeout", () =>
    AbortSignal.abort(reason),
  );
  context.mock.method(
    globalThis,
    "fetch",
    (_path: string, init: RequestInit) =>
      init.signal?.aborted
        ? Promise.reject(init.signal.reason)
        : Promise.resolve(Response.json({ batch })),
  );
  await assert.rejects(changeGroceryBatch("draft", batch, line), {
    name: "TimeoutError",
  });
  assert.equal(deadline.mock.callCount(), 1);
});

test("a failed refetch keeps the cached batch visible", async () => {
  const client = new QueryClient();
  const queryKey = groceryBatchKey(1);
  client.setQueryData(queryKey, batch, { updatedAt: 1 });
  await assert.rejects(
    client.fetchQuery({
      queryKey,
      queryFn: () => Promise.reject(new Error("Refetch failed")),
    }),
  );
  const markup = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(GroceryBatchSection, {
        person: 1,
        online: true,
        products: [],
      }),
    ),
  );
  assert.match(markup, /Grocery batch/);
  assert.match(markup, /synthetic-vendor-key/);
  assert.doesNotMatch(markup, /Couldn’t load grocery batch/);
});

const renderRecovery = (recovery: GroceryRecovery) =>
  renderToStaticMarkup(
    createElement(RecoveryControls, {
      recovery,
      disabled: false,
      submit: () => {},
    }),
  );

test("a stalled line offers retry binding and abandon", () => {
  assert.match(
    render({ ...batch, lines: [{ ...line, state: "executing" }] }),
    /Stalled.*Check recovery/,
  );
  const markup = renderRecovery({ actions: ["retry_binding", "abandon"] });
  assert.match(markup, />Retry binding</);
  assert.match(markup, />Abandon</);
  assert.doesNotMatch(markup, /Redraft|Adopt/);
});

test("a held line shows its candidates and manual entry", () => {
  assert.match(
    render({
      ...batch,
      lines: [{ ...line, state: "executing", restore_hold: 1 }],
    }),
    /On hold.*Check recovery/,
  );
  const markup = renderRecovery({
    actions: ["candidates", "adopt"],
    step: { number: 2, kind: "stock_add" },
    candidates: {
      object_ids: [],
      transaction_ids: ["Stock123"],
      complete: true,
    },
  });
  assert.match(markup, /Candidates: Stock123/);
  assert.match(markup, /Transaction ID.*name="recovery-id"/);
  assert.match(markup, />Adopt</);
});

test("a purchased_unbound response shows the stock notice when the batch closes", async (context) => {
  const decision = {
    action: "abandon",
    mutation_id: "00000000-0000-4000-8000-000000000001",
  } as const;
  context.mock.method(
    globalThis,
    "fetch",
    (path: string, init: RequestInit) => {
      assert.equal(path, "/api/pantry/groceries/batch/recovery");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), {
        batch_id: batch.id,
        batch_revision: batch.revision,
        line: line.number,
        line_revision: line.revision,
        decision,
      });
      return Response.json({
        batch: null,
        recovery: { outcome: "purchased_unbound" },
      });
    },
  );
  const result = await recoverGroceryLine(batch, line, decision);
  assert.match(
    render(result.batch, [], result.recovery),
    /Stock stays in Grocy/,
  );
});

test("an empty recovery action list still offers another check", () => {
  assert.match(renderRecovery({ actions: [] }), />Check recovery<\/button>/);
});

test("a retry-binding conflict shows that binding stopped", async (context) => {
  context.mock.method(globalThis, "fetch", () =>
    Response.json(
      { error: { code: "grocery_binding_changed" } },
      { status: 409 },
    ),
  );
  const stalled = { ...line, state: "executing" } as const;
  await assert.rejects(
    recoverGroceryLine(batch, stalled, { action: "retry_binding" }),
    (error: unknown) => {
      assert.equal(mutationMessage(error), "Binding stopped");
      return true;
    },
  );
});

test("a failed receipt photo without a batch shows its error", () => {
  const html = renderToStaticMarkup(
    createElement(GroceryBatchCard, {
      batch: null,
      disabled: false,
      busy: false,
      complete: false,
      error: "Couldn’t read the photo",
      change: () => {},
      run: () => {},
      showCard: false,
    }),
  );
  assert.match(html, /role="alert"[^>]*>Couldn’t read the photo/);
  assert.doesNotMatch(html, /<section[^>]*\shidden(?:\s|=|>)/);
});
