import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { buildDefinition } from "../src/agent/definition.ts";
import { type AgentProgress, turnBudget } from "../src/agent/driver.ts";
import { createHarborwallDriver } from "../src/agent/harborwall-driver.ts";
import { createAgentDriver } from "../src/agent/own-key-driver.ts";
import fixtures from "./fixtures/harborwall-v1/conformance-fixtures.json" with {
  type: "json",
};
import { test } from "./support/hang-ceiling.ts";

const { valid, invalid } = fixtures;
const [appUserId] = valid.appUserId;
const [capability] = valid.capabilities;
const [created] = valid.createTurnResponse;
const [example] = valid.createTurnRequest;
const toolResult = valid.toolResultRequest.find((result) => result.ok);
const call = valid.event.find((event) => event.type === "tool_call");
assert.ok(
  appUserId && capability && created && example && call && toolResult?.result,
);
const apiKey = "invented-harbor-key";
const access = {
  clientId: "invented-access-id",
  secret: "invented-access-secret",
};
const options = { appUserId, apiKey, address: "http://127.0.0.1:1" };
const { conversationId: chat, turnId: turn } = created;
const api = "/api/app/v1";
const chatPath = `${api}/conversations/${chat}`;
const toolPath = `${chatPath}/tool-results/${call.callId}`;
const { appId, definitionVersion, sourceHash } = buildDefinition();
const definition = { appId, definitionVersion, sourceHash };
const pin = (payload: object) => ({ ...payload, ...definition });
const snapshot = (status: string | null) =>
  pin(
    valid.conversation.find(
      (row) => (row.lastTurn?.status ?? null) === status,
    ) ?? assert.fail(),
  );
const error = (code: string) =>
  valid.httpError.find((row) => row.error.code === code) ?? assert.fail(code);
const event = (name: string) =>
  valid.event.find((row) => (row.reason ?? row.code ?? row.type) === name) ??
  assert.fail(name);
const page = (first: number, ...names: string[]) => ({
  events: names.map((name, offset) => ({
    ...valid.eventEnvelope[0],
    eventId: first + offset,
    event: event(name),
  })),
});
const success = { status: "ok", reply: example.text, limit: null };
const choose = z.strictObject({ value: z.number() });
const output = toolResult.result;
const started = { ...created, idempotent: true };
const resume = {
  kind: "turn",
  chat,
  turn,
  event: 2,
  reply: example.text,
} as const;
const request = () => ({
  messageId: example.clientMessageId,
  messages: [{ role: "user" as const, content: example.text }],
  context: "",
  instructions: "Use the supplied tool.",
  tools: {
    schemas: { choose },
    parameters: { choose },
    async execute(name: string, args: unknown) {
      assert.equal(name, call.name);
      assert.deepEqual(args, call.args);
      return { output, endTurn: true };
    },
  },
  budget: turnBudget({ now: () => new Date() }, new AbortController().signal),
});

test("both drivers complete the published tool-ended turn and refuse a conflicting retry", async (context) => {
  const turnPath = `${chatPath}/turns`;
  const payload = { ...example, expectedDefinitionVersion: definitionVersion };
  let turnPosts = 0;
  let toolPosts = 0;
  let failed: unknown;
  let deleted = false;
  const server = createServer(async (incoming, outgoing) => {
    const respond = (body: unknown, status = 200) =>
      outgoing
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(body));
    try {
      assert.equal(incoming.headers.authorization, `Bearer ${apiKey}`);
      assert.equal(incoming.headers["x-harborwall-app-user-id"], appUserId);
      if (incoming.url?.startsWith("/redirect")) {
        outgoing.writeHead(307, { Location: `${api}/capabilities` }).end();
        return;
      }
      assert.equal(incoming.headers["cf-access-client-id"], access.clientId);
      assert.equal(incoming.headers["cf-access-client-secret"], access.secret);
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : null;
      switch (`${incoming.method} ${incoming.url}`) {
        case `GET ${api}/capabilities`:
          return respond(pin(capability));
        case `POST ${api}/conversations`:
          assert.deepEqual(body, {
            expectedDefinitionVersion: definitionVersion,
          });
          return respond(snapshot(null), 201);
        case `GET ${chatPath}`:
          return deleted
            ? respond(error("not_found"), 404)
            : respond(snapshot(toolPosts ? "tool_ended_turn" : "running"));
        case `POST ${turnPath}`:
          if (body.text !== example.text)
            return respond(error("idempotency_conflict"), 409);
          assert.deepEqual(body, payload);
          return ++turnPosts === 1
            ? incoming.socket.destroy()
            : respond(started);
        case `POST ${toolPath}`:
          assert.deepEqual(body, toolResult);
          return ++toolPosts === 1
            ? incoming.socket.destroy()
            : respond(valid.toolResultResponse[0]);
        case `GET ${chatPath}/events?afterEventId=0`:
          return respond(page(1, "text_delta", "tool_call"));
        case `GET ${chatPath}/events?afterEventId=2`:
          return respond(page(3, "tool_ended_turn"));
        case `DELETE ${chatPath}`:
          if (deleted) return respond(error("not_found"), 404);
          deleted = true;
          return respond(valid.deleteConversationResponse[0]);
        default:
          return assert.fail(incoming.url);
      }
    } catch (caught) {
      failed ??= caught;
      respond(error("internal_error"), 500);
    }
  });
  server.listen(0, "127.0.0.1");
  context.after(() => {
    server.closeAllConnections();
    server.close();
    assert.ifError(failed);
  });
  await once(server, "listening");
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const remote = createHarborwallDriver({ ...options, address, access });
  const redirect = createHarborwallDriver({
    ...options,
    address: `${address}/redirect`,
    access,
  });
  await assert.rejects(redirect.test(), { message: "request_failed" });
  await remote.test();

  const callback = { name: call.name, arguments: JSON.stringify(call.args) };
  const toolCall = { id: call.callId, type: "function", function: callback };
  const message = {
    role: "assistant",
    content: example.text,
    tool_calls: [toolCall],
  };
  const completion = { choices: [{ finish_reason: "tool_calls", message }] };
  const model = { baseURL: address, apiKey, model: "fixture" };
  const local = createAgentDriver(
    model,
    () => false,
    async () => Response.json(completion),
  );
  for (const driver of [remote, local]) {
    let saved: AgentProgress | undefined;
    let executions = 0;
    const input = request();
    const execute = input.tools.execute;
    input.tools.execute = async (name, args) => {
      executions++;
      assert.ok(saved?.kind === "turn" && saved.event > 0);
      return execute(name, args);
    };
    const save = (progress: AgentProgress) => {
      saved = progress;
    };
    assert.deepEqual(await driver.runTurn(input, save), success);
    assert.ok(saved?.kind === "turn");
    assert.deepEqual(
      await driver.runTurn({ ...input, resume: saved }, save),
      success,
    );
    const messages = [{ role: "user" as const, content: "Changed" }];
    await assert.rejects(
      driver.runTurn({ ...input, resume: saved, messages }, save),
      /idempotency_conflict/,
    );
    assert.equal(executions, 1);
    await driver.deleteChat(saved.chat);
    await driver.deleteChat(saved.chat);
    assert.deepEqual(await driver.settle(saved), { kind: "missing" });
  }
  assert.equal(toolPosts, 2);
});

test("Harborwall recovers an expired cursor with the conversation state", async () => {
  for (const active of [true, false]) {
    let status = "running";
    let reads = 0;
    const driver = createHarborwallDriver(options, async (url, init) => {
      switch (String(url).slice(options.address.length)) {
        case `${api}/capabilities`:
          return Response.json(pin(capability));
        case chatPath:
          reads++;
          if (!active && reads === 2) status = "tool_ended_turn";
          return Response.json(snapshot(status));
        case `${chatPath}/turns`:
          return Response.json(started);
        case `${chatPath}/events?afterEventId=2`:
          return Response.json(error("cursor_expired"), { status: 410 });
        case `${chatPath}/events`:
          return Response.json(page(2, "tool_call", "key_revoked"));
        case `${chatPath}/turns/${turn}/stop`:
          assert.equal(init?.method, "POST");
          status = "stopped";
          return Response.json(valid.stopResponse[0]);
        default:
          return assert.fail(String(url));
      }
    });
    const input = {
      ...request(),
      resume: { ...resume, replyComplete: !active },
    };
    input.tools.execute = async () => assert.fail("Replayed a handled tool");
    const result = await driver.runTurn(input, () => {});
    assert.deepEqual(
      result,
      active
        ? { ...success, status: "agent_key_required", reply: "" }
        : success,
    );
    assert.equal(reads, 2);
    if (active) {
      await driver.stop(resume);
      const state = await driver.settle(resume);
      assert.ok(state.kind === "finished");
      assert.equal(state.outcome.status, "aborted");
    }
  }
});

test("Harborwall rejects invalid IDs, mismatched definitions and excess UTF-8 context", async () => {
  for (const id of valid.appUserId)
    assert.doesNotThrow(() =>
      createHarborwallDriver({ ...options, appUserId: id }),
    );
  for (const id of invalid.appUserId)
    assert.throws(
      () => createHarborwallDriver({ ...options, appUserId: id }),
      /invalid_app_user_id/,
    );

  const context = "😀".repeat(
    Math.floor(capability.limits.maxContextNoteBytes / 4) + 1,
  );
  for (const [response, expected] of [
    [
      Response.json({ ...pin(capability), sourceHash: capability.sourceHash }),
      "definition_mismatch",
    ],
    [
      Response.json(
        { error: { code: "invalid_api_key", message: apiKey } },
        { status: 401 },
      ),
      "invalid_api_key",
    ],
    [Response.json(pin(capability)), "agent_invalid_response"],
  ] as const) {
    const driver = createHarborwallDriver(options, async (url) => {
      assert.equal(String(url), `${options.address}${api}/capabilities`);
      return response;
    });
    const running = driver.runTurn({ ...request(), context }, () =>
      assert.fail(),
    );
    if (expected === "agent_invalid_response")
      assert.equal((await running).status, expected);
    else await assert.rejects(running, { message: expected });
  }
});
