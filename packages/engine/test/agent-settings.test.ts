import assert from "node:assert/strict";
import { modelCallTimeoutMs } from "../src/agent/client.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { insertAgentToken } from "../src/queries/insert-agent-token.ts";
import {
  accessFixture,
  assertionHeader,
  cookie,
  dummyHash,
  fixture,
  issuedAt,
  rejection,
  requestedWith,
  signAccessToken,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";

const path = "/api/settings/agent";
const testPath = `${path}/test`;
const address = "https://model.example.test/v1";
const api_key = "invented-model-key";
const draft = { address, model: "example-model", api_key };
const env = {
  DATABASE_URL: ":memory:",
  TARE_AGENT_MODEL_BASE_URL: "http://fixture-provider",
  TARE_AGENT_MODEL: "environment-model",
  TARE_AGENT_MODEL_API_KEY: "invented-env-key",
};
const key = Buffer.alloc(32, 7).toString("base64");

test("chat settings routes refuse mapped agent tokens and prevent caching on 401", async (context) => {
  const { app, database, admin } = accessFixture(context);
  insertAgentToken(database, {
    client_id: "example-agent",
    user_id: admin.id,
    name: "Example agent",
    created_at: issuedAt.toISOString(),
  });
  const service = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  for (const [method, target] of [
    ["GET", path],
    ["PUT", path],
    ["DELETE", path],
    ["POST", testPath],
  ] as const) {
    await rejection(
      await app.request(target, { method }),
      401,
      "unauthenticated",
    );
    await rejection(
      await app.request(target, { method, headers: service }),
      403,
      "forbidden",
    );
  }
});

test("saved settings replace environment settings until cleared, including after a key change", async (context) => {
  assert.equal(loadConfig(env).secretsKey, undefined);
  assert.throws(
    () => loadConfig({ ...env, TARE_SECRETS_KEY: "bad" }),
    /TARE_SECRETS_KEY/,
  );
  const config = loadConfig({ ...env, TARE_SECRETS_KEY: key });
  const { app, signIn, database } = fixture(context, { config });
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const request = (
    method: string,
    body?: object,
    target = path,
    server = app,
  ) => server.request(target, { method, headers, body: JSON.stringify(body) });
  const body = async (response: Response) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return response.json();
  };
  assert.deepEqual(await body(await request("GET")), {
    source: "environment",
    key_status: "set",
    can_save: true,
    harborwall_available: true,
    address: env.TARE_AGENT_MODEL_BASE_URL,
    model: null,
  });
  await rejection(await request("PUT", {}), 400, "invalid_request");
  for (const bad of [
    { address: "https://169.254.169.254" },
    { address: "http://model.example.test" },
    { api_key: "short" },
  ])
    await rejection(
      await request("PUT", { ...draft, ...bad }),
      400,
      "invalid_request",
    );
  assert.deepEqual(
    await body(await request("PUT", { ...draft, address: `${address}/` })),
    {
      source: "saved",
      key_status: "set",
      can_save: true,
      harborwall_available: true,
      address,
      model: draft.model,
    },
  );
  const without = (secretsKey?: Buffer) =>
    createApp({
      config: { ...config, secretsKey },
      database,
      clock: { now: () => issuedAt },
      dummyHash,
      verifyPassword: async () => false,
    });
  const rotated = without(Buffer.alloc(32, 2));
  assert.equal(
    (await body(await request("GET", undefined, path, rotated))).key_status,
    "reenter",
  );
  assert.equal(
    (await body(await request("GET", undefined, path, without()))).can_save,
    false,
  );
  const changed = { address: "http://fixture-model:8000", model: draft.model };
  await rejection(
    await request("POST", changed, testPath),
    409,
    "agent_key_required",
  );
  assert.equal(
    (await body(await request("PUT", changed))).key_status,
    "missing",
  );
  assert.equal((await body(await request("DELETE"))).source, "environment");
});

test("food turns use saved credentials and keep the key after a model-only edit", async (context) => {
  const { app, signIn } = fixture(context, {
    config: loadConfig({ ...env, TARE_SECRETS_KEY: key }),
  });
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const request = (target: string, method: string, body?: object) =>
    app.request(target, {
      method,
      headers,
      ...(body && { body: JSON.stringify(body) }),
    });
  const turn = async () => {
    const chat = await (await request("/api/agent/chat", "GET")).json();
    const started = await request("/api/agent/chat/turn", "POST", {
      chat_id: chat.chat_id,
      client_message_id: crypto.randomUUID(),
      text: "I ate example toast",
    });
    assert.equal(started.status, 202);
    const { id } = await started.json();
    while (true) {
      context.signal.throwIfAborted();
      const snapshot = await (await request("/api/agent/chat", "GET")).json();
      if (snapshot.turn?.id === id && snapshot.turn.state === "finished")
        return snapshot.turn.result;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  const requests: unknown[] = [];
  let reply = "Fixture reply";
  context.mock.method(
    globalThis,
    "fetch",
    async (url: URL, init: RequestInit) => {
      const { model } = await new Response(init.body).json();
      requests.push([
        url.href,
        new Headers(init.headers).get("Authorization"),
        model,
      ]);
      return completion("stop", { content: reply });
    },
  );

  assert.equal((await request(path, "PUT", draft)).status, 200);
  assert.equal((await turn()).reply, reply);
  const endpoint = `${address}/chat/completions`;
  const bearer = `Bearer ${api_key}`;
  assert.deepEqual(requests.at(-1), [endpoint, bearer, draft.model]);

  reply = api_key;
  const echoed = await turn();
  assert.deepEqual(echoed, {
    status: "agent_failed",
    reply: "",
    limit: null,
    rows: [],
  });

  reply = "Fixture reply";
  const model = "example-next-model";
  const edited = await request(path, "PUT", { address, model });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).key_status, "set");
  assert.equal((await turn()).reply, reply);
  assert.deepEqual(requests.at(-1), [endpoint, bearer, model]);
});

const completion = (finish_reason: string, message: object) =>
  Response.json({
    choices: [{ finish_reason, message: { role: "assistant", ...message } }],
  });

test("Settings Test reports the tool result and classifies provider failures", async (context) => {
  const { app, signIn } = fixture(context, {
    config: loadConfig({ ...env, TARE_SECRETS_KEY: key }),
  });
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const invalidKey = {
    error: {
      code: 400,
      message: "Please pass a valid API key",
      status: "INVALID_ARGUMENT",
    },
  };
  const refused = () => {
    throw new TypeError("Fixture connection refused");
  };
  const timeout = () => {
    throw new DOMException("Fixture deadline", "TimeoutError");
  };
  for (const [label, answer, expected] of [
    [
      "tool with extra arguments",
      () =>
        completion("tool_calls", {
          tool_calls: [
            {
              id: "fixture-call",
              type: "function",
              function: {
                name: "connection_check",
                arguments: '{"extra":true}',
              },
            },
          ],
        }),
      "ok",
    ],
    ["401", () => new Response(null, { status: 401 }), "bad_key"],
    [
      "Gemini 400",
      () => Response.json([invalidKey], { status: 400 }),
      "bad_key",
    ],
    [
      "400 with null code",
      () =>
        Response.json(
          { error: { ...invalidKey.error, code: null } },
          { status: 400 },
        ),
      "bad_key",
    ],
    [
      "unknown model",
      () =>
        Response.json({ error: { code: "model_not_found" } }, { status: 404 }),
      "unknown_model",
    ],
    ["connection refused", refused, "unreachable"],
    ["timeout", timeout, "test_failed"],
  ] as const) {
    await context.test(label, async (scenario) => {
      const deadline = scenario.mock.method(AbortSignal, "timeout");
      scenario.mock.method(globalThis, "fetch", async () => answer());
      const response = await app.request(testPath, {
        method: "POST",
        headers,
        body: JSON.stringify(draft),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: expected });
      assert.deepEqual(
        deadline.mock.calls.map(({ arguments: args }) => args),
        [[modelCallTimeoutMs]],
      );
    });
  }
});
