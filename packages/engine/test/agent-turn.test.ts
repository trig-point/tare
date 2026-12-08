import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { agentLimits } from "../src/agent/contract.ts";
import { runAgentTurn } from "../src/agent/turn.ts";
import { closeBatch } from "../src/grocery/batch-store.ts";
import { agentHarness } from "./support/agent-harness.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";

const turnPath = "/api/pantry/groceries/agent/turn";
const reply = (finish_reason: string, message: object) => ({
  choices: [{ finish_reason, message: { role: "assistant", ...message } }],
});
const text = (content: string) => reply("stop", { content });
type Call = [name: string, args: object, extra?: object];
const tools = (...calls: Call[]) =>
  reply("tool_calls", {
    content: null,
    tool_calls: calls.map(([name, args, extra], index) => ({
      id: `call-${index}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
      ...(extra ? { extra_content: extra } : {}),
    })),
  });
const unknownLine = (count: number): Call[] =>
  Array.from({ length: count }, () => ["find_food", { line: 99 }]);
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
    turn: (batchId: number | null = harness.readBatch()?.id ?? null) =>
      json(harness.admin, turnPath, {
        batch_id: batchId,
        messages: [{ role: "user", content: "Fill the batch" }],
      }),
  };
}

test("a loopback provider turn binds each tool to its line and carries the signature", async (context) => {
  const signature = { google: { thought_signature: "invented-signature" } };
  const fake = await setup(context, (index) =>
    index === 0
      ? tools(
          ["update_line", { line: 1, fields: { amount: 5 } }, signature],
          ["update_line", { line: 2, fields: { amount: 4 } }],
          ["find_food", { line: 99 }],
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
  const result = await runAgentTurn({
    deps: wiring.deps,
    identity: wiring.identity,
    owner: wiring.owner,
    grocery,
    batchId: fake.readBatch()?.id ?? null,
    messages: [{ role: "user", content: "Fill the batch" }],
    signal: abort.signal,
    fetcher: async () =>
      Response.json(
        tools(
          ["grocy_lookup", { line: 1 }],
          ["update_line", { line: 2, fields: { amount: 3 } }],
        ),
      ),
  });
  assert.deepEqual([result.status, result.progress], ["aborted", []]);
  assert.equal(fake.read()?.[1]?.draft.amount, undefined);
});

test("no model configured answers without a request and other people get not found", async (context) => {
  const fake = await setup(context, () => text("never"), false);
  const { status, body } = await fake.turn();
  assert.deepEqual(
    [status, body.status, fake.requests.length],
    [503, "no_agent_configured", 0],
  );
  // A schema-valid history longer than 64 KB is not a too-large body.
  const history = Array.from({ length: 21 }, (_entry, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: "a".repeat(4000),
  }));
  const long = await json(fake.admin, turnPath, {
    batch_id: null,
    messages: history,
  });
  assert.deepEqual(
    [long.status, long.body.status],
    [503, "no_agent_configured"],
  );
  const member = await fake.member.request(turnPath, {
    method: "POST",
    body: JSON.stringify({
      batch_id: null,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.deepEqual(
    [member.status, member.headers.get("Cache-Control")],
    [404, "no-store"],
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
      return tools(["update_line", { line: 1, fields: { amount: 9 } }]);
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
