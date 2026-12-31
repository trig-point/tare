import assert from "node:assert/strict";
import {
  agentCompletion,
  agentTools,
  groceryToolSchemas,
} from "../src/agent/client.ts";
import { loadConfig } from "../src/config.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { test } from "./support/hang-ceiling.ts";

// biome-ignore format: Keep related wire fixtures and assertions together.
{
  const settings = {
    TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1234/v1/",
    TARE_AGENT_MODEL: "fixture-model", TARE_AGENT_MODEL_API_KEY: "invented-agent-placeholder",
  };
  const load = (env = {}) => loadConfig({ DATABASE_URL: ":memory:", ...env });
  const config = load(settings);
  const model = config.agentModel;
  assert.ok(model);
  const unsafe = configuredEgressPredicate(config);
  const invalid = { status: "agent_invalid_response" };
  const signal = () => new AbortController().signal;
  const callFor = (name = "find_food", args = '{"line":1}', id = "tool") => ({ id, type: "function", function: { name, arguments: args } });
  const call = callFor();
  const choice = (finish_reason: string, message: object) => ({ finish_reason, message: { role: "assistant", ...message } });
  const envelope = (...choices: unknown[]) => Response.json({ choices });
  const text = (content = "Ready") => envelope(choice("stop", { content }));
  const tools = (...tool_calls: unknown[]) => envelope(choice("tool_calls", { tool_calls }));
  const complete = (fetcher: typeof fetch, abort = signal(), ms = 30_000) => agentCompletion(model, groceryToolSchemas, [], unsafe, abort, ms, fetcher);
  const send = (provider: typeof model, fetcher: typeof fetch, messages: string[] = []) => {
    const guard = configuredEgressPredicate({ ...config, agentModel: provider });
    return agentCompletion(provider, groceryToolSchemas, messages, guard, signal(), 30_000, fetcher);
  };
  const receive = (response: Response) => complete(async () => response);
  const update = (fields: object) => callFor("update_line", JSON.stringify({ line: 1, fields }));
  test("5: headers, attempts, redirects, byte cap, and abort", async () => {
    for (const status of [500, 429, 302]) {
      const requests: { url: string; init: RequestInit }[] = [];
      const canceled = Promise.withResolvers<void>();
      const result = await complete(async (url, init) => {
        requests.push({ url: String(url), init: init ?? {} });
        const stream = new ReadableStream({ cancel: canceled.resolve });
        return new Response(stream, { status, headers: { Location: "/other" } });
      });
      assert.equal(result.status, status === 429 ? "agent_rate_limited" : "agent_failed");
      const [sent] = requests;
      assert.ok(requests.length === 1 && sent);
      const { url, init: request } = sent;
      assert.deepEqual([url, request.method, request.redirect], ["http://127.0.0.1:1234/v1/chat/completions", "POST", "manual"]);
      assert.deepEqual(Object.fromEntries(new Headers(request?.headers)), {
        accept: "application/json", authorization: `Bearer ${model.apiKey}`,
        "content-type": "application/json",
      });
      assert.ok(request.body instanceof ReadableStream);
      const { stream: streaming, model: modelName, tools: sentTools } = JSON.parse(await new Response(request.body).text());
      assert.deepEqual([streaming, modelName, sentTools], [false, model.model, agentTools]);
      await expectCancel(canceled.promise);
    }
    assert.deepEqual(await receive(text("a".repeat(1_000_000))), invalid);
    for (const stage of ["fetch", "body"]) {
      const abort = new AbortController();
      const started = Promise.withResolvers<void>();
      const canceled = Promise.withResolvers<void>();
      const body = new ReadableStream({ pull: () => started.resolve(), cancel: canceled.resolve });
      const pending = complete(async (_url, init) => {
        if (stage === "body") return new Response(body);
        started.resolve();
        const active = init?.signal;
        assert.ok(active);
        return new Promise((_resolve, reject) => {
          active.addEventListener("abort", () => reject(active.reason));
        });
      }, abort.signal);
      await started.promise;
      abort.abort();
      if (stage === "body") await expectCancel(canceled.promise);
      assert.equal((await pending).status, "agent_failed", stage);
    }
  });
  async function expectCancel(canceled: Promise<void>) {
    const nextTurn = new Promise<boolean>((resolve) => setImmediate(resolve, false));
    assert.ok(await Promise.race([canceled.then(() => true), nextTurn]));
  }
  test("5b: rounds and caps deadlines and refuses invalid budgets", async (context) => {
    const deadlines: number[] = [];
    context.mock.method(AbortSignal, "timeout", (ms: number) => {
      deadlines.push(ms);
      return signal();
    });
    let sends = 0;
    const fetcher = async () => text(String(++sends));
    for (const ms of [12.5, 29_999.5, 60_000, 0, -1, NaN])
      assert.equal((await complete(fetcher, signal(), ms)).status, ms > 0 ? "ok" : "agent_failed", String(ms));
    assert.deepEqual([deadlines, sends], [[13, 30_000, 30_000], 3]);
  });
  test("6: bad arguments are recoverable but malformed envelopes are refused", async () => {
    const valid = await receive(tools(call));
    assert.equal(valid.status === "ok" && (valid.calls[0]?.input as { line: number }).line, 1);
    const extras = ["{", '{"line":1,"name":"raw search"}', "null", "[]"];
    for (const args of extras) {
      const result = await receive(tools(call, callFor("find_food", args, "second")));
      assert.ok(result.status === "ok");
      assert.deepEqual(result.calls.map(({ kind }) => kind), ["valid", "invalid"]);
    }
    assert.equal((await receive(tools(callFor("find_food", '{"line":1,"name":"invented-agent-placeholder"')))).status, "agent_failed");
    for (const response of [
      tools(call, { ...call, id: undefined }),
      tools(call, callFor("execute_grocery", '{"line":1}', "unknown")),
      tools(call, call), tools(),
      envelope(choice("tool_calls", { tool_calls: [call] }), choice("length", {})),
      envelope(choice("stop", { content: "Ready", tool_calls: [call] })),
      envelope(choice("content_filter", { content: "Ready" })),
    ])
      assert.deepEqual(await receive(response), invalid);
    assert.equal((await receive(envelope(choice("length", { tool_calls: [call] })))).status, "agent_incomplete");
  });
  test("6b: update_line accepts only suggestion fields", async () => {
    const fields = {
      name: "Fixture", amount: 2, quantity_per_serving: 1,
      purchased_date: "2026-01-01", best_before_date: "2026-01-02",
    };
    assert.equal((await receive(tools(update(fields)))).status, "ok");
    const forbidden = { kcal: 100, barcode: null, food_id: 1, stock_intent: null, grocy_product_id: 1 };
    for (const [name, value] of Object.entries(forbidden)) {
      const result = await receive(tools(update({ ...fields, [name]: value })));
      assert.equal(result.status === "ok" && result.calls[0]?.kind, "invalid", name);
    }
  });
  test("9: the separate agent trio is all-or-none", () => {
    assert.equal(load({}).agentModel, null);
    assert.deepEqual(load(settings).agentModel, {
      baseURL: "http://127.0.0.1:1234/v1/", model: "fixture-model", apiKey: "invented-agent-placeholder",
    });
    for (const name of Object.keys(settings))
      assert.throws(() => load({ ...settings, [name]: " " }), {
        message: `${name} must be set when an agent model is configured`,
      });
    assert.throws(() => load({ ...settings, TARE_AGENT_MODEL_BASE_URL: "file:///tmp/example" }),
      /TARE_AGENT_MODEL_BASE_URL must be an HTTP or HTTPS URL/);
  });
  test("10: the reasoning effort is sent only when set", async () => {
    for (const [value, sent] of [["low", "low"], [" high ", "high"], ["  ", undefined], [undefined, undefined]] as const) {
      const provider = load({ ...settings, TARE_AGENT_MODEL_REASONING_EFFORT: value }).agentModel;
      assert.ok(provider);
      let body: Record<string, unknown> = {};
      await send(provider, async (_url, init) => {
        body = await new Response(init?.body).json();
        return text();
      });
      assert.equal(body.model, "fixture-model");
      assert.equal(body.reasoning_effort, sent);
      assert.equal("reasoning_effort" in body, sent !== undefined);
    }
  });
  test("10b: a bad reasoning effort, or one without a model, stops startup", () => {
    assert.throws(() => load({ ...settings, TARE_AGENT_MODEL_REASONING_EFFORT: "extreme" }),
      /TARE_AGENT_MODEL_REASONING_EFFORT must be none, minimal, low, medium or high/);
    assert.throws(() => load({ TARE_AGENT_MODEL_REASONING_EFFORT: "low" }),
      /TARE_AGENT_MODEL_REASONING_EFFORT requires TARE_AGENT_MODEL_BASE_URL/);
  });
  test("11: the model tool list is fixed and MCP keeps its existing operations", () => {
    assert.equal(agentTools.map((tool) => tool.function.name).join(" "),
      "find_food grocy_lookup lookup_barcode search_food_candidates search_online update_line");
    const mcp = new Set(agentOperationsFor("access").map(({ name }) => name));
    for (const name of ["add_source_food", "execute_grocery"]) assert.ok(mcp.has(name));
    for (const name of ["grocy_lookup", "update_line"]) assert.ok(!mcp.has(name));
  });
  test("13: egress refuses the agent key in URL, message, and reply", async () => {
    let sends = 0;
    const fetcher = async () => text(String(++sends));
    assert.equal((await send(model, fetcher, [model.apiKey])).status, "agent_failed");
    assert.equal((await send({ ...model, baseURL: model.baseURL + model.apiKey }, fetcher)).status, "agent_failed");
    assert.equal(sends, 0);
  });
  const quoted = { ...model, apiKey: 'fixture-"quote\\key' };
  const twiceEscaped = [1, 2].reduce((value) => JSON.stringify(value).slice(1, -1), quoted.apiKey);
  for (const [label, response] of [
    ["text", text(twiceEscaped)], ["id", tools(callFor("find_food", '{"line":1}', twiceEscaped))],
  ] as const) test(`13 direct ${label}: refuses the twice-escaped key`, async () =>
    assert.equal((await send(quoted, async () => response)).status, "agent_failed"));
  test("13 raw: refuses a key in an unused envelope field", async () =>
    assert.equal((await receive(Response.json({ ...await text().json(), id: model.apiKey }))).status, "agent_failed"));
  test("6 stop: requires string content", async () => {
    for (const message of [{ content: null }, {}])
      assert.deepEqual(await receive(envelope(choice("stop", message))), invalid);
  });
  const escaped = model.apiKey.replace(/^i/, "\\u0069");
  const rawText = `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"${escaped}"}}]}`;
  for (const [label, response] of [
    ["text", new Response(rawText)], ["id", tools(callFor("find_food", '{"line":1}', model.apiKey))],
  ] as const) test(`13 output ${label}: refuses the agent key`, async () => {
    const guardOutput = (value: string) => value.startsWith('{"status":"ok"') && unsafe(value);
    const result = await agentCompletion(model, groceryToolSchemas, [], guardOutput, signal(), 30_000, async () => response);
    assert.equal(result.status, "agent_failed");
  });
  test("13 duplicate: rebuilds arguments after duplicate properties collapse", async () => {
    const args = `{"line":1,"fields":{"name":"${escaped}","name":"Fixture"}}`;
    const result = await receive(tools(callFor("update_line", args)));
    assert.ok(result.status === "ok");
    assert.equal(result.calls[0]?.wire.function.arguments, '{"line":1,"fields":{"name":"Fixture"}}');
    assert.deepEqual(result.calls[0]?.input, { line: 1, fields: { name: "Fixture" } });
  });
  test("13b: short placeholders work and configured keys are refused", async () => {
    const local = { ...model, baseURL: "http://localhost:11434/v1", apiKey: "local" };
    let sends = 0;
    const result = await send(local, async () => text(String(++sends)));
    assert.deepEqual([result.status, sends], ["ok", 1]);
    const predicate = configuredEgressPredicate({
      grocy: { url: "http://grocy/api", apiKey: "fixture-grocy", username: "fixture" },
      orderModel: { ...model, apiKey: "fixture-order" },
      vision: { ...model, provider: "anthropic", apiKey: "fixture-vision" },
      usdaApiKey: "fixture-usda",
      agentModel: model,
    });
    for (const key of ["fixture-grocy", "fixture-order", "fixture-vision", "fixture-usda", model.apiKey]) assert.ok(predicate(key));
  });
  test("13c: scans decoded argument strings containing a quoted key", async () => {
    const name = `${quoted.apiKey} ${quoted.apiKey}`;
    const args = JSON.stringify({ line: 1, fields: { name } }).replaceAll("fixture", "\\u0066ixture");
    const guard = configuredEgressPredicate({ ...config, agentModel: quoted });
    const inspect = (value: string) => value === name && guard(value);
    const result = await agentCompletion(quoted, groceryToolSchemas, [], inspect, signal(), 30_000, async () => tools(callFor("update_line", args)));
    assert.equal(result.status, "agent_failed");
  });
}
