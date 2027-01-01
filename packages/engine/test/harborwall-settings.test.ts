import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { buildDefinition } from "../src/agent/definition.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import {
  cookie,
  dummyHash,
  fixture,
  rejection,
  requestedWith,
} from "./auth-support.ts";
import fixtures from "./fixtures/harborwall-v1/conformance-fixtures.json" with {
  type: "json",
};
import { test } from "./support/hang-ceiling.ts";

const env = {
  TARE_SESSION_DAYS: "365",
  DATABASE_URL: ":memory:",
  TARE_SECRETS_KEY: Buffer.alloc(32, 5).toString("base64"),
};
const settings = "/api/settings/agent";
const appKey = "invented-harborwall-key";
const access = {
  clientId: "invented-access-id",
  secret: "invented-access-secret",
};
const idHeader = "x-harborwall-app-user-id";

test("Harborwall settings and Test are refused while the option is off", async (context) => {
  const { app, signIn } = fixture(context, {
    config: loadConfig(env),
    harborwallAvailable: false,
  });
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const body = JSON.stringify({
    driver: "harborwall",
    address: "https://harbor.example.test",
    api_key: appKey,
  });
  for (const [method, path] of [
    ["PUT", settings],
    ["POST", `${settings}/test`],
  ] as const) {
    const response = await app.request(path, { method, headers, body });
    await rejection(response, 409, "harborwall_unavailable");
  }
});

test("Harborwall binds saved fields to the address", async (context) => {
  let matchingDefinition = false;
  const users = new Set<string>();
  let serveFailure: unknown;
  const { valid } = fixtures;
  const { appId, definitionVersion, sourceHash } = buildDefinition();
  const server = createServer((incoming, outgoing) => {
    const respond = (payload: unknown, status = 200) =>
      outgoing
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(payload));
    try {
      assert.equal(incoming.headers.authorization, `Bearer ${appKey}`);
      assert.equal(incoming.headers["cf-access-client-id"], access.clientId);
      assert.equal(incoming.headers["cf-access-client-secret"], access.secret);
      const user = incoming.headers[idHeader];
      assert.equal(typeof user, "string");
      assert.match(String(user), /^[0-9a-f-]{36}$/);
      users.add(String(user));
      const wire = "/api/app/v1";
      assert.equal(incoming.url, `${wire}/capabilities`);
      return respond({
        ...valid.capabilities[0],
        appId,
        definitionVersion,
        sourceHash: matchingDefinition ? sourceHash : "old",
      });
    } catch (error) {
      serveFailure ??= error;
      return respond({ error: { code: "internal_error" } }, 500);
    }
  });
  server.listen(0, "127.0.0.1");
  context.after(() => {
    server.closeAllConnections();
    server.close();
    assert.ifError(serveFailure);
  });
  await once(server, "listening");
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { app, signIn, database, admin } = fixture(context, {
    config: loadConfig(env),
    harborwallAvailable: true,
  });
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const send = async (method: string, target: string, body?: object) =>
    app.request(target, { method, headers, body: JSON.stringify(body) });
  const draft = { driver: "harborwall", address };
  const save = (body: object) => send("PUT", settings, body);
  const check = (body: object) => send("POST", `${settings}/test`, body);
  const current = () =>
    send("GET", settings).then((response) => response.json());
  assert.equal((await save({ ...draft, api_key: appKey, access })).status, 200);
  assert.equal((await current()).access_status, "set");
  const mismatch = await check({ ...draft, address: `${address}/` });
  assert.deepEqual(await mismatch.json(), {
    status: "definition_mismatch",
    issues: ["Import tare.harborwall.json in Harborwall."],
  });
  matchingDefinition = true;
  assert.deepEqual(await (await check(draft)).json(), { status: "ok" });
  database.exec(
    "UPDATE agent_settings SET access_id_envelope = access_secret_envelope",
  );
  const damaged = await current();
  assert.equal(damaged.key_status, "set");
  assert.equal(damaged.access_status, "reenter");
  await rejection(await check(draft), 409, "agent_key_required");
  assert.equal((await save({ ...draft, access })).status, 200);
  const rotated = createApp({
    database,
    config: loadConfig({
      ...env,
      TARE_SECRETS_KEY: Buffer.alloc(32, 9).toString("base64"),
    }),
    harborwallAvailable: true,
    clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
    dummyHash,
    verifyPassword: async () => false,
  });
  const rotatedSave = (body: object) =>
    rotated.request(settings, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
  const rotatedView = await (
    await rotatedSave({ ...draft, api_key: appKey })
  ).json();
  assert.equal(rotatedView.key_status, "set");
  assert.equal(rotatedView.access_status, "reenter");
  assert.equal(
    (await (await rotatedSave({ ...draft, access })).json()).access_status,
    "set",
  );
  const changed = { ...draft, address: `${address}/different` };
  await rejection(await check(changed), 409, "agent_key_required");
  await rejection(
    await save({ ...draft, address: "https://[fe80::1]" }),
    400,
    "invalid_request",
  );

  const { chat_id } = await (await send("GET", "/api/agent/chat")).json();
  const message = database
    .prepare(
      "INSERT INTO agent_chat_messages (chat_id, role, content, created_at) VALUES (?, 'user', 'Example', ?)",
    )
    .run(chat_id, "2026-01-01T00:00:00.000Z").lastInsertRowid;
  database
    .prepare(
      "INSERT INTO agent_chat_turns (id, chat_id, client_message_id, state) VALUES (?, ?, 'pending', 'running')",
    )
    .run(message, chat_id);
  await rejection(await save(changed), 409, "turn_active");
  assert.equal((await current()).address, address);
  database.prepare("DELETE FROM agent_chat_turns WHERE id = ?").run(message);
  const updated = await save(changed);
  assert.equal(updated.status, 200);
  const view = await updated.json();
  assert.equal(view.key_status, "missing");
  assert.equal(view.access_status, undefined);
  assert.ok(!JSON.stringify(view).includes(appKey));
  await rejection(await check(changed), 409, "agent_key_required");
  assert.equal(users.size, 1);

  const userId = () =>
    database
      .prepare(
        "SELECT app_user_id FROM agent_harborwall_users WHERE user_id = ?",
      )
      .pluck()
      .get(admin.id);
  const before = userId();
  assert.equal((await send("DELETE", settings)).status, 200);
  assert.equal(userId(), before);
  assert.equal((await current()).source, "none");
});

test("Settings Test lets an unexpected error reach the request error handler", async (context) => {
  const { app, signIn } = fixture(context, {
    config: loadConfig(env),
    harborwallAvailable: true,
  });
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const logs = context.mock.method(console, "error", () => {});
  context.mock.method(AbortSignal, "timeout", () => {
    throw new Error("unreachable");
  });
  const response = await app.request(`${settings}/test`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      driver: "harborwall",
      address: "http://127.0.0.1:1",
      api_key: appKey,
    }),
  });
  await rejection(response, 500, "internal");
  assert.deepEqual(
    logs.mock.calls.map(({ arguments: args }) => args),
    [["request_failed", "Error"]],
  );
});
