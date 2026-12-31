import assert from "node:assert/strict";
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
    address: null,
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
  const probe = "/api/food/agent/turn";
  assert.equal(
    (await (await request("POST", undefined, probe, rotated)).json()).status,
    "agent_key_required",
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
  assert.equal((await request("POST", undefined, probe)).status, 400);
});
