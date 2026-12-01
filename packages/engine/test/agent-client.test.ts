import assert from "node:assert/strict";
import { agentCompletion, agentTools } from "../src/agent/client.ts";
import { loadConfig } from "../src/config.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { test } from "./support/hang-ceiling.ts";

// biome-ignore format: Keep related wire fixtures and assertions together.
{
  const settings = {
    TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1234/v1/",
    TARE_AGENT_MODEL: "fixture-model",
    TARE_AGENT_MODEL_API_KEY: "invented-agent-placeholder",
  };
  const load = (env = {}) => loadConfig({ DATABASE_URL: ":memory:", ...env });
  const config = load(settings);
  const model = config.agentModel;
  assert.ok(model);
  const unsafe = configuredEgressPredicate(config);
  const invalid = { status: "agent_invalid_response" };
  const signal = () => new AbortController().signal;
  const callFor = (name = "find_food", args = '{"line":1}', id = "tool") =>
    ({ id, type: "function", function: { name, arguments: args } });
  const call = callFor();
  const choice = (finish_reason: string, message: object) =>
    ({ finish_reason, message: { role: "assistant", ...message } });
  const envelope = (...choices: unknown[]) => Response.json({ choices });
  const text = (content = "Ready") => envelope(choice("stop", { content }));
  const tools = (...tool_calls: unknown[]) => envelope(choice("tool_calls", { tool_calls }));
  const complete = (fetcher: typeof fetch, abort = signal(), ms = 30_000) => agentCompletion(model, [], unsafe, abort, ms, fetcher);
  const send = (provider: typeof model, fetcher: typeof fetch, messages: string[] = []) => {
    const guard = configuredEgressPredicate({ ...config, agentModel: provider });
    return agentCompletion(provider, messages, guard, signal(), 30_000, fetcher);
  };
  const receive = (response: Response) => complete(async () => response);
  const update = (fields: object) => callFor("update_line", JSON.stringify({ line: 1, fields }));

  test("5: headers, attempts, redirects, byte cap, and abort", async () => {
    for (const status of [500, 429, 302]) {
      const requests: { url: string; init: RequestInit }[] = [];
      const canceled = Promise.withResolvers<void>();
      const stream = new ReadableStream({ cancel: canceled.resolve });
      const result = await complete(async (_url, init) => {
        requests.push({ url: String(_url), init: init ?? {} });
        return new Response(stream, { status, headers: { Location: "/other" } });
      });
      assert.equal(result.status, status === 429 ? "agent_rate_limited" : "agent_failed");
      assert.equal(requests.length, 1);
      const [{ url, init: request }] = requests;
      assert.equal(url, "http://127.0.0.1:1234/v1/chat/completions");
      assert.equal(request.method, "POST");
      assert.deepEqual(Object.fromEntries(new Headers(request?.headers)), {
        accept: "application/json",
        authorization: `Bearer ${model.apiKey}`,
        "content-type": "application/json",
      });
      assert.equal(request?.redirect, "manual");
      assert.ok(request.body instanceof ReadableStream);
      const payload = JSON.parse(await new Response(request.body).text());
      assert.deepEqual([payload.stream, payload.model, payload.tools], [false, model.model, agentTools]);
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
    assert.equal(await Promise.race([canceled.then(() => true), nextTurn]), true);
  }

  test("5b: fractional budget sends once and zero budget sends nothing", async () => {
    const sends: number[] = [];
    for (const ms of [0, 12.5]) {
      const fetcher = async () => text(String(sends.push(ms)));
      const result = await complete(fetcher, signal(), ms);
      assert.equal(result.status, ms ? "ok" : "agent_failed");
    }
    assert.deepEqual(sends, [12.5]);
  });

  test("6: a malformed call invalidates the whole envelope", async () => {
    const valid = await receive(tools(call));
    assert.equal(valid.status === "ok" && valid.calls[0]?.input.line, 1);
    const extras = ["{", '{"line":1,"name":"raw search"}', "null", "[]"];
    for (const response of [
      tools(call, { ...call, id: undefined }),
      tools(call, callFor("execute_grocery", '{"line":1}', "unknown")),
      ...extras.map((args) => tools(call, callFor("find_food", args, "second"))),
      tools(call, call),
      tools(),
      envelope(choice("tool_calls", { tool_calls: [call] }), choice("length", {})),
      envelope(choice("stop", { content: "Ready", tool_calls: [call] })),
      envelope(choice("content_filter", { content: "Ready" })),
    ])
      assert.deepEqual(await receive(response), invalid);
    const truncated = envelope(choice("length", { tool_calls: [call] }));
    assert.deepEqual(await receive(truncated), { status: "agent_incomplete" });
  });

  test("6b: update_line accepts only suggestion fields", async () => {
    const fields = {
      name: "Fixture", amount: 2, quantity_per_serving: 1,
      purchased_date: "2026-01-01", best_before_date: "2026-01-02",
    };
    assert.equal((await receive(tools(update(fields)))).status, "ok");
    const forbidden = { kcal: 100, barcode: null, food_id: 1, stock_intent: null, grocy_product_id: 1 };
    for (const [name, value] of Object.entries(forbidden))
      assert.deepEqual(await receive(tools(update({ ...fields, [name]: value }))), invalid, name);
  });

  test("9: the separate agent trio is all-or-none", () => {
    assert.equal(load({}).agentModel, null);
    assert.deepEqual(load(settings).agentModel, {
      baseURL: "http://127.0.0.1:1234/v1/",
      model: "fixture-model",
      apiKey: "invented-agent-placeholder",
    });
    for (const name of Object.keys(settings))
      assert.throws(() => load({ ...settings, [name]: " " }), {
        message: `${name} must be set when an agent model is configured`,
      });
    const badURL = { ...settings, TARE_AGENT_MODEL_BASE_URL: "file:///tmp/example" };
    assert.throws(() => load(badURL), /TARE_AGENT_MODEL_BASE_URL must be an HTTP or HTTPS URL/);
  });

  test("11: the model tool list is fixed and MCP keeps its existing operations", () => {
    const expected = "find_food grocy_lookup lookup_barcode search_food_candidates search_online update_line";
    assert.equal(agentTools.map((tool) => tool.function.name).join(" "), expected);
    const mcp = agentOperationsFor("access").map(({ name }) => name);
    assert.ok(mcp.includes("add_source_food") && mcp.includes("execute_grocery"));
    assert.ok(!mcp.includes("grocy_lookup") && !mcp.includes("update_line"));
  });

  test("13: egress refuses the agent key in URL, message, and reply", async () => {
    let sends = 0;
    const fetcher = async () => text(String(++sends));
    const leaked = { ...model, baseURL: model.baseURL + model.apiKey };
    assert.equal((await send(model, fetcher, [model.apiKey])).status, "agent_failed");
    assert.equal((await send(leaked, fetcher)).status, "agent_failed");
    assert.equal(sends, 0);
  });

  const escaped = model.apiKey.replace(/^i/, "\\u0069");
  const rawText = `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"${escaped}"}}]}`;
  for (const [label, response] of [
    ["text", new Response(rawText)], ["id", tools(callFor("find_food", '{"line":1}', model.apiKey))],
  ] as const) test(`13 output ${label}: refuses the agent key`, async () => {
    assert.equal((await receive(response)).status, "agent_failed");
  });

  test("13 duplicate: rebuilds arguments after duplicate properties collapse", async () => {
    const args = `{"line":1,"fields":{"name":"${escaped}","name":"Fixture"}}`;
    const result = await receive(tools(callFor("update_line", args)));
    assert.ok(result.status === "ok");
    assert.equal(result.calls[0]?.wire.function.arguments, '{"line":1,"fields":{"name":"Fixture"}}');
    assert.deepEqual(result.calls[0]?.input, { line: 1, fields: { name: "Fixture" } });
  });

  test("13b: short placeholders work and configured keys are refused", async () => {
    const baseURL = "http://localhost:11434/v1";
    let sends = 0;
    const fetcher = async () => text(String(++sends));
    const result = await send({ ...model, baseURL, apiKey: "local" }, fetcher);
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

  test("13c: decoded argument text cannot expose a key with JSON escapes", async () => {
    // Joining the surrogates changes the serialized spelling of the key.
    const apiKey = '\udc00fixture-"quote\\key';
    const custom = { ...model, apiKey };
    const probe = update({ name: `\ud800${apiKey} \ud800${apiKey}` });
    probe.function.arguments = probe.function.arguments.replaceAll("fixture", "\\u0066ixture");
    const result = await send(custom, async () => tools(probe));
    assert.equal(result.status, "agent_failed");
  });
}
