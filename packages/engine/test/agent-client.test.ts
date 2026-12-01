import assert from "node:assert/strict";
import { agentCompletion, agentTools } from "../src/agent/client.ts";
import { loadConfig } from "../src/config.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { test } from "./support/hang-ceiling.ts";

const settings = {
  TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1234/v1/",
  TARE_AGENT_MODEL: "fixture-model",
  TARE_AGENT_MODEL_API_KEY: "invented-agent-placeholder",
};
const load = (env: Record<string, string>) =>
  loadConfig({ DATABASE_URL: ":memory:", ...env });
const config = load(settings);
const model = config.agentModel;
assert.ok(model);
const unsafe = configuredEgressPredicate(config);
const fn = { name: "find_food", arguments: '{"line":1}' };
const call = { id: "call_fixture", type: "function", function: fn };
const reply = (finish_reason: string, message: object) =>
  Response.json({
    choices: [{ finish_reason, message: { role: "assistant", ...message } }],
  });
const text = (content: string) => reply("stop", { content });
const tools = (tool_calls: unknown[]) => reply("tool_calls", { tool_calls });
const fetchCompletion = (
  fetcher: typeof fetch,
  signal = new AbortController().signal,
) => agentCompletion(model, [], unsafe, signal, 30_000, fetcher);
const receive = (response: Response) => fetchCompletion(async () => response);

test("5: headers, attempts, redirects, byte cap, and abort", async () => {
  for (const [status, expected] of new Map([
    [500, "agent_failed"],
    [429, "agent_rate_limited"],
    [302, "agent_failed"],
  ])) {
    const requests: RequestInit[] = [];
    const result = await fetchCompletion(async (_url, init) => {
      requests.push(init ?? {});
      return new Response(null, { status, headers: { Location: "/other" } });
    });
    assert.equal(result.status, expected);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.deepEqual(Array.from(new Headers(request?.headers).keys()), [
      "accept",
      "authorization",
      "content-type",
    ]);
    assert.equal(request?.redirect, "manual");
    assert.equal(
      JSON.parse(await new Response(request.body).text()).stream,
      false,
    );
  }
  const oversized = await receive(text("a".repeat(1_000_000)));
  assert.equal(oversized.status, "agent_invalid_response");
  const abort = new AbortController();
  const started = Promise.withResolvers<void>();
  const pending = fetchCompletion(async (_url, init) => {
    started.resolve();
    return new Promise((_resolve, reject) =>
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason),
        { once: true },
      ),
    );
  }, abort.signal);
  await started.promise;
  abort.abort();
  assert.equal((await pending).status, "agent_failed");
});

test("6: a malformed call invalidates the whole envelope", async () => {
  const valid = await receive(tools([call]));
  assert.equal(valid.status === "ok" && valid.calls[0]?.input.line, 1);
  const second = { ...call, id: "second" };
  for (const bad of [
    { ...call, id: undefined },
    { ...second, function: { ...fn, name: "execute_grocery" } },
    { ...second, function: { ...fn, arguments: "{" } },
    {
      ...second,
      function: { ...fn, arguments: '{"line":1,"name":"raw search"}' },
    },
  ]) {
    const result = await receive(tools([call, bad]));
    assert.deepEqual(result, { status: "agent_invalid_response" });
  }
  const truncated = await receive(reply("length", { tool_calls: [call] }));
  assert.deepEqual(truncated, { status: "agent_incomplete" });
});

test("9: the separate agent trio is all-or-none", () => {
  assert.equal(load({}).agentModel, null);
  assert.deepEqual(load(settings).agentModel, model);
  for (const name of Object.keys(settings))
    assert.throws(() => load({ ...settings, [name]: " " }), {
      message: `${name} must be set when an agent model is configured`,
    });
  const badURL = {
    ...settings,
    TARE_AGENT_MODEL_BASE_URL: "file:///tmp/example",
  };
  assert.throws(() => load(badURL), {
    message: "TARE_AGENT_MODEL_BASE_URL must be an HTTP or HTTPS URL",
  });
});

test("11: the model tool list is fixed and MCP keeps its existing operations", () => {
  const expected =
    "find_food grocy_lookup lookup_barcode search_food_candidates search_online update_line".split(
      " ",
    );
  assert.deepEqual(
    agentTools.map(({ function: { name } }) => name),
    expected,
  );
  const mcp = agentOperationsFor("access").map(({ name }) => name);
  assert.ok(mcp.includes("add_source_food"));
  assert.ok(mcp.includes("execute_grocery"));
  assert.ok(!mcp.includes("grocy_lookup") && !mcp.includes("update_line"));
});

test("13: egress refuses the agent key in URL, message, and reply", async () => {
  let sends = 0;
  const fetcher = async () => {
    sends++;
    return text("Ready");
  };
  const signal = new AbortController().signal;
  const leaked = { ...model, baseURL: `${model.baseURL}${model.apiKey}` };
  const url = await agentCompletion(
    leaked,
    [],
    unsafe,
    signal,
    30_000,
    fetcher,
  );
  const body = await agentCompletion(
    model,
    [model.apiKey],
    unsafe,
    signal,
    30_000,
    fetcher,
  );
  assert.deepEqual(
    [url.status, body.status, sends],
    ["agent_failed", "agent_failed", 0],
  );
  assert.equal((await receive(text(model.apiKey))).status, "agent_failed");
  const args = `{"line":1,"fields":{"name":"\\u0069${model.apiKey.slice(1)}"}}`;
  const escaped = {
    ...call,
    function: { name: "update_line", arguments: args },
  };
  assert.equal((await receive(tools([escaped]))).status, "agent_failed");
});
