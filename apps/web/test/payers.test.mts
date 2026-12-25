import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { ApiError } from "../src/api.ts";
import {
  ChangedElsewhere,
  moveFailureText,
  payerCardsQuery,
  payersKey,
  readPayers,
  savePayer,
} from "../src/day-delivery-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const {
  draftOf,
  draftPayer,
  draftProblem,
  payerFailure,
  PayerForm,
  PayerList,
  payerSave,
  payerSummary,
} = await import("../src/payers.tsx");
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

test("the card select shows the choice, a gone card and no default before a read", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const before = made("Card A");
  await savePayer({ kind: "add", payer: before });
  await admin.request("/api/plan/payment-cards", {
    method: "POST",
    body: JSON.stringify({
      cards: [{ card_id: "card-a", brand: "Visa", last_four: "0001" }],
    }),
  });
  await savePayer({ kind: "change", before, payer: before, card: "card-a" });
  const read = payerCardsQuery(1).queryFn;
  const cards = await read({ signal });
  assert.deepEqual(cards.choices, [
    { payer: "Card A", card_id: "card-a", missing: false },
  ]);
  const form = (shown: typeof cards | null | undefined) =>
    renderToStaticMarkup(
      createElement(PayerForm, {
        open: { before, draft: draftOf(before) },
        cards: shown,
        busy: false,
        pending: false,
        onDraft: () => {},
        onCancel: () => {},
        onSave: () => {},
      }),
    );
  assert.match(form(cards), /Default card.*selected="">Visa 0001</);
  const gone = {
    cards: [],
    choices: [{ payer: "Card A", card_id: "card-a", missing: true }],
  };
  assert.match(form(gone), /disabled="" selected="">Card not on your account</);
  assert.doesNotMatch(form(undefined), /Default card/);
  assert.match(form(null), /Couldn’t load cards/);
  assert.doesNotMatch(form(null), /Default card/);
});

test("a picked card that left the list stays shown and is still sent", () => {
  const before = made("Card A");
  let sent: unknown;
  let form: ReturnType<typeof PayerForm> | undefined;
  const markup = renderToStaticMarkup(
    createElement(() => {
      // Called as a function so the test can reach the form's own submit handler.
      form = PayerForm({
        open: { before, draft: { ...draftOf(before), card: "card-b" } },
        cards: {
          cards: [{ card_id: "card-a", brand: "Visa", last_four: "0001" }],
          choices: [{ payer: "Card A", card_id: "card-a", missing: false }],
        },
        busy: false,
        pending: false,
        onDraft: () => {},
        onCancel: () => {},
        onSave: (change) => {
          sent = change;
        },
      });
      return form;
    }),
  );
  assert.match(markup, /disabled="" selected="">Card not on your account</);
  form?.props.onSubmit({ preventDefault: () => {} });
  assert.deepEqual(sent, {
    kind: "change",
    before,
    payer: before,
    card: "card-b",
  });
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

test("a save whose reply is lost rereads the list", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(
    globalThis,
    "fetch",
    async (path: string, options: RequestInit) => {
      const response = await admin.request(path, options);
      if (options.method === "POST") throw new TypeError("Reply lost");
      return response;
    },
  );
  const client = new QueryClient();
  client.setQueryData(payersKey(1), []);
  const save = payerSave(client, 1, { saved: () => {}, changed: () => {} });
  await assert.rejects(
    client
      .getMutationCache()
      .build(client, save)
      .execute({ kind: "add", payer: made("Card A") }),
  );
  assert.equal(client.getQueryState(payersKey(1))?.isInvalidated, true);
});

test("an entry that cannot be saved says why", () => {
  const draft = { ...draftOf(), name: "Card A" };
  assert.equal(draftProblem(draft), null);
  const cases: [object, string][] = [
    [{ name: " " }, "Enter a name"],
    [{ limit: "$25" }, "Digits only, like 25 or 25.50"],
    [{ limit: "1,000" }, "Digits only, like 25 or 25.50"],
    [{ weekdays: [] }, "Pick at least one day"],
    [{ windows: [{ start: "09:00", end: "" }] }, "Fill in both times"],
  ];
  for (const [change, reason] of cases)
    assert.equal(draftProblem({ ...draft, ...change }), reason);
});

test("a save still running keeps a reopened list's buttons off", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const client = new QueryClient();
  const save = payerSave(client, 1, { saved: () => {}, changed: () => {} });
  const landed = client
    .getMutationCache()
    .build(client, save)
    .execute({ kind: "add", payer: made("Card A") });
  const list = () =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(PayerList, {
          person: 1,
          payers: [made("Card B")],
          online: true,
        }),
      ),
    );
  assert.match(list(), /<button[^>]*aria-label="Edit Card B"[^>]*disabled=""/);
  await landed;
  assert.doesNotMatch(list(), /disabled=""/);
});
