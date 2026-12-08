import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentStatuses } from "../../../packages/engine/src/agent/contract.ts";
import {
  addEntry,
  type ChatEntry,
  continueText,
  photoFailure,
  sendAgentTurn,
  showBatch,
  turnEntry,
} from "../src/agent-chat-api.ts";
import { ApiError } from "../src/api.ts";
import {
  type GroceryBatch,
  groceryBatchKey,
  photoGroceryBatch,
} from "../src/grocery-batch-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { AgentChat, AgentChatView, ContinueButton } = await import(
  "../src/agent-chat.tsx"
);
const { GroceryBatchSection } = await import("../src/grocery-batch.tsx");

const line = {
  number: 1,
  revision: 3,
  state: "draft",
  lifecycle: "ready",
  eligible: true,
  restore_hold: 0,
  blockers: [] as string[],
  purchased_date: "2026-01-01",
  draft: { name: "Example oat drink" },
  provenance: {},
} as const;
const batch = {
  id: 7,
  revision: 5,
  connection: "current",
  withheld: false,
  lines: [line],
} satisfies GroceryBatch;
const result = (
  status: (typeof agentStatuses)[number],
  limit: "tool_calls" | null = null,
) => ({ status, reply: status === "ok" ? "Hi" : "", limit, progress: [] });
const view = (entries: ChatEntry[], shown: GroceryBatch = batch) =>
  renderToStaticMarkup(
    createElement(AgentChatView, {
      batch: shown,
      line: "",
      setLine: () => {},
      draft: "",
      setDraft: () => {},
      busy: false,
      send: () => {},
      attach: () => {},
      entries: entries.map((entry, id) => ({ ...entry, id })),
    }),
  );

test("reload clears the transcript and keeps the batch, candidates and runner state without a model turn", (context) => {
  const fetched = context.mock.method(globalThis, "fetch", () =>
    Promise.reject(new Error("unexpected request")),
  );
  const touched: string[] = [];
  const stores = ["localStorage", "sessionStorage", "indexedDB"];
  for (const name of stores)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get: () => touched.push(name),
    });
  context.after(() =>
    stores.forEach((name) => Reflect.deleteProperty(globalThis, name)),
  );
  assert.match(view([{ role: "user", text: "Hi" }]), />Hi</);

  const candidates = [{ source: "off", source_food_id: 4, name: "Rice" }];
  const stalled = {
    ...line,
    number: 2,
    state: "executing",
    draft: { candidates },
  } as const;
  const client = new QueryClient();
  client.setQueryData(
    groceryBatchKey(1),
    { ...batch, lines: [line, stalled] },
    { updatedAt: 1 },
  );
  const section = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(GroceryBatchSection, {
        person: 1,
        online: false,
        products: [],
      }),
    ),
  );
  assert.doesNotMatch(view([]), />Hi</);
  assert.match(section, /Example oat drink/);
  assert.match(section, /Stalled.*Check recovery/);
  assert.deepEqual([fetched.mock.callCount(), touched], [0, []]);

  // Inputs stay off until the batch has loaded.
  const chat = (loaded: boolean) => {
    const own = new QueryClient();
    if (loaded) own.setQueryData(groceryBatchKey(1), batch, { updatedAt: 1 });
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: own },
        createElement(AgentChat, { person: 1, online: true }),
      ),
    );
  };
  assert.match(chat(false), /<textarea[^>]*disabled=""/);
  assert.doesNotMatch(chat(true), /<textarea[^>]*disabled=""/);
});

test("a different batch starts with no transcript, line or draft, and a late reply for the old batch is dropped", () => {
  const entries = [{ id: 1, role: "user" as const, text: "Hi" }];
  const state = { batchId: 7, entries, line: "1", draft: "unsent" };
  const clean = { entries: [], line: "", draft: "" };
  assert.deepEqual(showBatch(state, 8), { batchId: 8, ...clean });
  assert.deepEqual(showBatch(state, null), { batchId: null, ...clean });
  assert.equal(showBatch(state, 7), state);
  assert.equal(showBatch({ ...state, batchId: null }, 8).entries, entries);
  const late = { id: 2, role: "note" as const, text: "Stopped", limit: true };
  const next = showBatch(state, 8);
  assert.equal(addEntry(next, 7, late), next);
  assert.deepEqual(addEntry(next, 8, late).entries, [late]);
});

test("a label photo is offered only for draft lines, and refusals have their own message", () => {
  const locked = { ...line, number: 3, state: "finished" } as const;
  const options = view([], { ...batch, lines: [line, locked] }).match(
    /<option value="\d+"/g,
  );
  assert.deepEqual(options, ['<option value="1"']);
  assert.equal(
    photoFailure(new ApiError(409, "grocery_line_locked")),
    "That line is locked",
  );
  assert.match(
    photoFailure(new ApiError(409, "grocery_batch_changed")),
    /batch changed/,
  );
});

test("a turn that ends at a limit shows a continue button that starts the next turn", async (context) => {
  const entry = turnEntry(result("limit_reached", "tool_calls"));
  assert.match(view([entry]), />Continue</);

  const sent: string[] = [];
  const button = ContinueButton({
    busy: false,
    send: (text: string) => sent.push(text),
  }) as ReactElement<{ children: ReactElement<{ onClick: () => void }> }>;
  button.props.children.props.onClick();
  assert.deepEqual(sent, [continueText]);

  let body: unknown;
  context.mock.method(
    globalThis,
    "fetch",
    (_path: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return Response.json(result("ok"));
    },
  );
  await sendAgentTurn(batch, [entry, { role: "user", text: continueText }]);
  assert.deepEqual(body, {
    batch_id: 7,
    messages: [{ role: "user", content: continueText }],
  });
});

test("with no agent configured the panel says so", async (context) => {
  context.mock.method(globalThis, "fetch", () =>
    Response.json(result("no_agent_configured"), { status: 503 }),
  );
  const answer = turnEntry(
    await sendAgentTurn(null, [{ role: "user", text: "Hi" }]),
  );
  assert.match(view([answer]), /No agent is set up/);
  for (const status of agentStatuses)
    assert.ok(turnEntry(result(status)).text.split(" ").length <= 8, status);
});

test("a photo attach sends the extraction request and shows the result on the line", async (context) => {
  const added = { ...line, number: 2, draft: { name: "Receipt oat drink" } };
  const requests: [string, string | null, unknown][] = [];
  context.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    requests.push([
      url,
      new Headers(init.headers).get("Content-Type"),
      init.body,
    ]);
    return Response.json({ batch: { ...batch, lines: [line, added] } });
  });
  const image = new Blob(["image"], { type: "image/png" });
  const receipt = await photoGroceryBatch("receipt", batch, null, image);
  await photoGroceryBatch("label", batch, line, image);
  const query = "batch_id=7&batch_revision=5";
  assert.deepEqual(requests, [
    [`/api/pantry/groceries/batch/photo/receipt?${query}`, "image/png", image],
    [
      `/api/pantry/groceries/batch/photo/label?${query}&line=1&line_revision=3`,
      "image/png",
      image,
    ],
  ]);
  assert.equal(receipt?.lines[1]?.draft.name, "Receipt oat drink");
});

test("agent text is rendered as plain text, never as markup", () => {
  const markup = view([
    { role: "assistant", text: '<img src=x onerror="a()"> **b**' },
  ]);
  assert.match(markup, /&lt;img src=x/);
  assert.doesNotMatch(markup, /<img|<strong/);
});
