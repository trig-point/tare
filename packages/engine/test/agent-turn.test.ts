import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { runChatTurn } from "../src/agent/chat.ts";
import { agentLimits } from "../src/agent/contract.ts";
import { runFoodTurn } from "../src/agent/food-turn.ts";
import { closeBatch } from "../src/grocery/batch-store.ts";
import { selectPerson } from "../src/queries/select-person.ts";
import { agentHarness } from "./support/agent-harness.ts";
import { test } from "./support/hang-ceiling.ts";

const reply = (finish_reason: string, message: object) => ({
  choices: [{ finish_reason, message: { role: "assistant", ...message } }],
});
const text = (content: string) => reply("stop", { content });
type Call = [name: string, args: object, extra?: object];
const tools = (...calls: Call[]) => toolReply(null, calls);
const toolReply = (content: string | null, calls: Call[]) =>
  reply("tool_calls", {
    content,
    tool_calls: calls.map(([name, args, extra], index) => ({
      id: `call-${index}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
      ...(extra ? { extra_content: extra } : {}),
    })),
  });
const unknownLine = (count: number): Call[] =>
  Array.from({ length: count }, () => ["grocery_find_food", { line: 99 }]);
const toolResults = (request?: { messages: Record<string, unknown>[] }) =>
  (request?.messages ?? [])
    .filter(({ role }) => role === "tool")
    .map(({ content }) => JSON.parse(String(content)));

/** A real HTTP server on a loopback port, so the turn goes through the real fetch path. */
async function provider(
  context: TestContext,
  respond: (index: number) => object | Promise<object>,
) {
  const requests: { messages: Record<string, unknown>[] }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", async () => {
      requests.push(JSON.parse(body));
      const answer = await respond(requests.length - 1);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.closeAllConnections());
  context.after(() => server.close());
  const { port } = server.address() as { port: number };
  return { requests, baseURL: `http://127.0.0.1:${port}/v1` };
}

async function setup(
  context: TestContext,
  respond: (index: number) => object | Promise<object>,
  configured = true,
) {
  const fake = await provider(context, respond);
  const harness = await agentHarness(
    context,
    configured
      ? {
          baseURL: fake.baseURL,
          model: "fixture-model",
          apiKey: "invented-agent-placeholder",
        }
      : null,
  );
  return {
    ...harness,
    ...fake,
    turn: async (batchId: number | null = harness.readBatch()?.id ?? null) => {
      const wiring = harness.toolContext();
      const result = await runChatTurn({
        deps: wiring.deps,
        identity: wiring.identity,
        grocery: wiring.grocery,
        batchId,
        messages: [{ role: "user", content: "Fill the batch" }],
        call: { signal: new AbortController().signal },
      });
      return {
        status:
          result.status === "ok" || result.status === "limit_reached"
            ? 200
            : result.status === "batch_changed"
              ? 409
              : 503,
        body: {
          status: result.status,
          reply: result.reply,
          limit: result.limit,
          progress: result.progress,
        },
      };
    },
    foodTurn: async (actor = harness.admin) => {
      const wiring = harness.toolContext();
      const person = selectPerson(harness.database, { id: actor.user.id });
      assert.ok(person);
      const body = await runFoodTurn({
        deps: wiring.deps,
        identity: { person, credential: "session" },
        grocery: wiring.grocery,
        messages: [{ role: "user", content: "I bought example rice cakes." }],
        rows: [],
        call: { signal: new AbortController().signal },
      });
      return { status: body.status === "ok" ? 200 : 503, body };
    },
  };
}

test("a loopback provider turn binds each tool to its line and carries the signature", async (context) => {
  const signature = { google: { thought_signature: "invented-signature" } };
  const fake = await setup(context, (index) =>
    index === 0
      ? tools(
          [
            "grocery_update_line",
            { line: 1, fields: { amount: 5 } },
            signature,
          ],
          ["grocery_update_line", { line: 2, fields: { amount: 4 } }],
          ["grocery_find_food", { line: 99 }],
        )
      : text("Updated"),
  );
  await fake.add({ amount: 2 });
  await fake.add({ name: "Example rice cakes" }, null);
  const { status, body } = await fake.turn();
  assert.equal(status, 200);
  assert.deepEqual(body, {
    status: "ok",
    reply: "Updated",
    limit: null,
    progress: [2],
  });
  const [first, second] = fake.requests;
  assert.match(String(first?.messages[0]?.content), /Example oat drink/);
  const assistant = second?.messages.find(({ role }) => role === "assistant");
  assert.deepEqual(
    (assistant?.tool_calls as { extra_content?: object }[])[0]?.extra_content,
    signature,
  );
  const [sticky, saved, invalid] = toolResults(second);
  assert.equal(sticky.refused, "grocery_field_sticky");
  assert.deepEqual(
    [saved, invalid],
    [{ saved: true }, { error: "invalid_line" }],
  );
  const [line, other] = fake.read() ?? [];
  assert.deepEqual([line?.draft.amount, other?.draft.amount], [2, 4]);
});

test("turn limits stop the loop and report which one", async (context) => {
  const many = await setup(context, () =>
    tools(...unknownLine(agentLimits.toolCalls + 1)),
  );
  const { body } = await many.turn();
  assert.deepEqual(
    [body.status, body.limit, many.requests.length],
    ["limit_reached", "tool_calls", 1],
  );

  const loop = await setup(context, () => tools(...unknownLine(1)));
  assert.deepEqual(
    [(await loop.turn()).body.limit, loop.requests.length],
    ["model_calls", agentLimits.modelCalls],
  );

  const stepped = await setup(context, () => {
    stepped.clockState.now += agentLimits.turnMs / 2 + 1;
    return tools(...unknownLine(1));
  });
  assert.deepEqual(
    [(await stepped.turn()).body.limit, stepped.requests.length],
    ["turn_time", 2],
  );
});

test("a reply with no text and no tools is never a success", async (context) => {
  for (const content of ["", " \n\t"]) {
    const fake = await setup(context, () => text(content));
    const { status, body } = await fake.turn();
    assert.deepEqual([status, body.status], [503, "agent_invalid_response"]);
  }
});

test("nothing is written after the caller aborts during a tool call", async (context) => {
  const model = {
    baseURL: "http://127.0.0.1:1/v1",
    model: "fixture-model",
    apiKey: "invented-agent-placeholder",
  };
  const fake = await agentHarness(context, model);
  await fake.add({ barcode: { code: "012345678905", amount: 1 } });
  await fake.add({ name: "Example rice cakes" }, null);
  const abort = new AbortController();
  const wiring = fake.toolContext();
  const grocery = {
    barcodeRows: async () => {
      abort.abort();
      return { status: "failed", reason: "transport" };
    },
  } as unknown as typeof wiring.grocery;
  const result = await runChatTurn({
    deps: wiring.deps,
    identity: wiring.identity,
    grocery,
    batchId: fake.readBatch()?.id ?? null,
    messages: [{ role: "user", content: "Fill the batch" }],
    call: { signal: abort.signal },
    fetcher: async () =>
      Response.json(
        tools(
          ["grocery_grocy_lookup", { line: 1 }],
          ["grocery_update_line", { line: 2, fields: { amount: 3 } }],
        ),
      ),
  });
  assert.deepEqual([result.status, result.progress], ["aborted", []]);
  assert.equal(fake.read()?.[1]?.draft.amount, undefined);
});

test("no model configured answers without a request", async (context) => {
  const fake = await setup(context, () => text("never"), false);
  const { status, body } = await fake.turn();
  assert.deepEqual(
    [status, body.status, fake.requests.length],
    [503, "no_agent_configured", 0],
  );
});

test("a turn for a batch that is no longer the current one is refused", async (context) => {
  const stale = await setup(context, () => text("never"));
  const shown = stale.readBatch()?.id ?? 0;
  const refused = await stale.turn(shown + 1);
  assert.deepEqual(
    [refused.status, refused.body.status, stale.requests.length],
    [409, "batch_changed", 0],
  );

  // Another tab swaps the batch while the model is still answering.
  const swapped = await setup(context, async (index) => {
    if (index === 0) {
      closeBatch(swapped.database, {
        batch_id: swapped.readBatch()?.id ?? 0,
        user_id: swapped.admin.user.id,
      });
      await swapped.add({ name: "Example rice cakes" }, null);
      return tools(["grocery_update_line", { line: 1, fields: { amount: 9 } }]);
    }
    return text("never");
  });
  const { status, body } = await swapped.turn();
  assert.deepEqual(
    [status, body.status, swapped.requests.length],
    [409, "batch_changed", 1],
  );
  assert.equal(swapped.read()?.[0]?.draft.amount, undefined);
});

test("the food route saves a new grocery draft and returns the food card", async (context) => {
  const fake = await setup(context, (index) =>
    index === 0
      ? tools(
          ["grocery_add_lines", { names: ["Example crackers", "💫"] }],
          [
            "grocery_add_lines",
            { names: ["  Example   oat drink  ", "Example rice cakes"] },
          ],
        )
      : tools(
          ["grocery_update_line", { line: 2, fields: { amount: 3 } }],
          [
            "propose_entries",
            {
              rows: [
                { words: "Example muffin", reference: null, servings: null },
              ],
            },
          ],
          ["grocery_add_lines", { names: ["Example crackers"] }],
        ),
  );
  const batch = fake.readBatch();
  assert.ok(batch);
  closeBatch(fake.database, {
    batch_id: batch.id,
    user_id: fake.admin.user.id,
  });
  const { status, body } = await fake.foodTurn();
  assert.equal(status, 200);
  assert.equal(
    body.reply,
    "Check these before you confirm. Grocery list updated.",
  );
  assert.deepEqual(toolResults(fake.requests[1]), [
    { error: "invalid_grocery_name" },
    { lines: [1, 2], existing: [] },
  ]);
  assert.deepEqual(
    body.rows.map(({ words }: { words: string }) => words),
    ["Example muffin"],
  );
  assert.deepEqual(
    fake.read()?.map(({ draft }) => [draft.name, draft.amount]),
    [
      ["Example oat drink", undefined],
      ["Example rice cakes", 3],
    ],
  );
});

test("retrying grocery names after a provider failure keeps one draft line", async (context) => {
  const fake = await setup(context, (index) => {
    if (index === 0)
      return tools([
        "grocery_add_lines",
        { names: ["  Example   oat drink  ", "example oat drink"] },
      ]);
    if (index === 1) return { choices: [] };
    if (index === 2)
      return tools(["grocery_add_lines", { names: ["EXAMPLE OAT DRINK"] }]);
    return toolReply("The grocery draft is ready.", [
      [
        "propose_entries",
        {
          rows: [{ words: "Example muffin", reference: null, servings: null }],
        },
      ],
    ]);
  });
  const batch = fake.readBatch();
  assert.ok(batch);
  closeBatch(fake.database, {
    batch_id: batch.id,
    user_id: fake.admin.user.id,
  });
  assert.equal((await fake.turn(null)).body.status, "agent_invalid_response");
  const retry = await fake.turn();
  assert.equal(retry.status, 200);
  assert.deepEqual(
    fake.read()?.map(({ draft }) => draft.name),
    ["Example oat drink"],
  );
  assert.deepEqual(toolResults(fake.requests[1]), [
    { lines: [1], existing: [1] },
  ]);
  assert.deepEqual(toolResults(fake.requests[3]), [
    { lines: [], existing: [1] },
  ]);
  assert.equal(retry.body.reply, "The grocery draft is ready.");
});

test("the food route refuses grocery calls from a person who does not own the pantry", async (context) => {
  const fake = await setup(context, (index) =>
    index === 0
      ? tools(
          ["grocery_add_lines", { names: ["Example rice cakes"] }],
          ["grocery_find_food", { line: 1 }],
        )
      : text("Pantry unavailable"),
  );
  const { status } = await fake.foodTurn(fake.member);
  assert.equal(status, 200);
  assert.deepEqual(toolResults(fake.requests[1]), [
    { error: "grocery_not_found" },
    { error: "grocery_not_found" },
  ]);
  assert.equal(fake.read()?.length, 1);
});
