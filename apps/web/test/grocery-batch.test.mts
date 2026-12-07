import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { batchResponse } from "../../../packages/engine/src/grocery/batch-operations.ts";
import { createEgressPredicate } from "../../../packages/engine/src/pantry/egress.ts";
import {
  changeGroceryBatch,
  type GroceryBatch,
  readGroceryBatch,
} from "../src/grocery-batch-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { GroceryBatchCard } = await import("../src/grocery-batch.tsx");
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
const render = (batch: GroceryBatch | null) =>
  renderToStaticMarkup(
    createElement(GroceryBatchCard, {
      batch,
      disabled: false,
      busy: false,
      complete: false,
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
