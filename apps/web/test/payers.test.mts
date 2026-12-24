import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { ApiError } from "../src/api.ts";
import {
  ChangedElsewhere,
  moveFailureText,
  readPayers,
  savePayer,
} from "../src/day-delivery-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { draftOf, draftPayer, payerFailure, PayerForm, payerSummary } =
  await import("../src/payers.tsx");
const signal = new AbortController().signal;
const made = (name: string, limit = "") => {
  // Days and channels in the engine's order, so it reads back exactly as sent.
  const payer = draftPayer({
    ...draftOf(),
    name,
    limit,
    weekdays: ["monday"],
    channels: ["groceries", "lunch"],
  });
  assert.ok(payer);
  return payer;
};

test("adding, changing and removing a way to pay keeps the others", async (context) => {
  const { admin, member } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const first = made("Card A");
  const second = made("Card B", "25");
  await savePayer({ kind: "add", payer: first });
  await savePayer({ kind: "add", payer: second });
  assert.deepEqual(await readPayers(signal), [first, second]);
  const changed = { ...first, delivery: "work" as const };
  await savePayer({ kind: "change", before: first, payer: changed });
  assert.deepEqual(await readPayers(signal), [changed, second]);
  await savePayer({ kind: "remove", before: changed });
  assert.deepEqual(await readPayers(signal), [second]);
  context.mock.method(globalThis, "fetch", member.request);
  assert.deepEqual(await readPayers(signal), []);
});

test("a change made elsewhere since the page loaded is kept or refused", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const first = made("Card A");
  const second = made("Card B");
  await savePayer({ kind: "add", payer: first });
  await savePayer({ kind: "add", payer: second });
  const elsewhere = { ...second, daily_cents: 900 };
  await savePayer({ kind: "change", before: second, payer: elsewhere });
  await savePayer({
    kind: "change",
    before: first,
    payer: { ...first, delivery: "work" },
  });
  const kept = await readPayers(signal);
  assert.deepEqual(kept[1], elsewhere);
  for (const change of [
    { kind: "change", before: second, payer: second },
    { kind: "remove", before: second },
  ] as const)
    await assert.rejects(savePayer(change), (error) => {
      assert.ok(error instanceof ChangedElsewhere);
      assert.deepEqual(error.payers, kept);
      assert.equal(payerFailure(error), "Changed elsewhere, try again");
      return true;
    });
  assert.deepEqual(await readPayers(signal), kept);
});

test("each refusal shows its own sentence", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const refusal = async (change: object) =>
    payerFailure(
      await savePayer({
        kind: "add",
        payer: { ...made("Card A"), ...change },
      }).then(
        () => assert.fail("saved"),
        (error: unknown) => error,
      ),
    );
  assert.equal(await refusal({ weekdays: [] }), "Pick at least one day");
  assert.equal(
    await refusal({ windows: [{ start: "12:00", end: "11:00" }] }),
    "Hours must end later and not overlap",
  );
  assert.equal(
    await refusal({ daily_cents: -1 }),
    "Daily limit is out of range",
  );
  for (const [code, sentence] of [
    ["invalid_payer", "Use a name of 1 to 40 characters"],
    ["unknown_weekday", "That day isn’t valid"],
    ["duplicate_payer", "That name is taken"],
    ["payer_in_use", "An upcoming order uses it"],
    ["day_budget_exceeded", "A day already plans more than that"],
  ])
    assert.equal(payerFailure(new ApiError(409, code)), sentence);
});

test("a new way to pay starts with the defaults and no rename later", () => {
  const payer = draftPayer({ ...draftOf(), name: "Card A" });
  assert.ok(payer);
  assert.deepEqual(payerSummary(payer), [
    "Home · Lunch and groceries",
    "Every day · 9:00 AM to 9:00 PM",
    "No limit",
  ]);
  assert.equal(draftPayer({ ...draftOf(payer), channels: [] }), null);
  const form = (before: typeof payer | null) =>
    renderToStaticMarkup(
      createElement(PayerForm, {
        open: { before, draft: draftOf(before ?? undefined) },
        busy: false,
        pending: false,
        onDraft: () => {},
        onCancel: () => {},
        onSave: () => {},
      }),
    );
  assert.match(form(null), />Name<input/);
  assert.doesNotMatch(form(payer), />Name<input/);
  assert.equal(
    moveFailureText(new ApiError(409, "ask_agent_to_add_payer")),
    "Add a way to pay in Settings",
  );
});
