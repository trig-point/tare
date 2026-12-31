import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { modelCallTimeoutMs } from "../src/agent/client.ts";
import {
  assertChatDefinition,
  buildDefinition,
} from "../src/agent/definition.ts";
import { type AgentProgress, turnBudget } from "../src/agent/driver.ts";
import {
  createHarborwallDriver,
  HarborwallStartUnavailable,
} from "../src/agent/harborwall-driver.ts";
import { createAgentDriver } from "../src/agent/own-key-driver.ts";
// Copied from trig-point/cairn at 871e4c9acfb9254b53a0682dfd0a2cb15017e8fa.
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
  appUserId &&
    capability &&
    created &&
    example &&
    call?.callId &&
    toolResult?.result,
);
const capabilityFixture = capability;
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
interface FixtureEnvelope {
  eventId: number;
  event: { type: string; [field: string]: unknown };
}
const page = (first: number, ...names: string[]) => ({
  events: names.map<FixtureEnvelope>((name, offset) => ({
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
          return Response.json(pin(capabilityFixture));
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
      "agent_definition_mismatch",
    ],
    [
      Response.json(error("definition_mismatch"), { status: 409 }),
      "agent_definition_mismatch",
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
    else if (expected === "agent_definition_mismatch") {
      await assert.rejects(running, (actual) => {
        assert.throws(
          () => assertChatDefinition("wrong-hash"),
          (reference) => {
            assert.deepEqual(actual, reference);
            return true;
          },
        );
        return true;
      });
    } else assert.equal((await running).status, "agent_key_required");
  }
});

type ScriptedResponse = (
  url: URL,
  init?: RequestInit,
) => Response | Promise<Response>;
function scriptedTurn(
  respond: ScriptedResponse,
  pause?: (ms: number) => Promise<void>,
) {
  return createHarborwallDriver(
    options,
    async (url, init) => {
      const path = new URL(String(url));
      switch (path.pathname) {
        case `${api}/capabilities`:
          return Response.json(pin(capabilityFixture));
        case `${api}/conversations`:
          return Response.json(snapshot(null));
        case `${chatPath}/turns`:
          return Response.json(created);
        default:
          return respond(path, init);
      }
    },
    pause,
  );
}

test("the outgoing guard refuses a turn without sending it", async () => {
  const text = "Example blocked body";
  const driver = createHarborwallDriver(
    { ...options, unsafe: (value) => value.includes(text) },
    async (url) => {
      switch (new URL(String(url)).pathname) {
        case `${api}/capabilities`:
          return Response.json(pin(capability));
        case `${api}/conversations`:
          return Response.json(snapshot(null));
        default:
          return assert.fail("Blocked turn reached the network");
      }
    },
  );
  let saved: AgentProgress | undefined;
  await assert.rejects(
    driver.runTurn(
      { ...request(), messages: [{ role: "user", content: text }] },
      (position) => {
        saved = position;
      },
    ),
    HarborwallStartUnavailable,
  );
  assert.deepEqual(saved, { kind: "chat", chat, event: 0 });
});

test("429 retries the same tool result and grows the poll pause until an event", async () => {
  let now = 0;
  const waits: number[] = [];
  const responses = [
    Response.json(error("rate_limited"), { status: 429 }),
    ...Array.from({ length: 4 }, () => Response.json({ events: [] })),
    Response.json(page(1, "text_delta", "tool_call")),
    Response.json({ events: [] }),
    Response.json(page(3, "tool_ended_turn")),
  ];
  let executions = 0;
  const payloads: unknown[] = [];
  const driver = scriptedTurn(
    async (url, init) => {
      if (url.pathname === toolPath) {
        payloads.push(await new Response(init?.body).json());
        return payloads.length === 1
          ? Response.json(error("rate_limited"), { status: 429 })
          : Response.json(valid.toolResultResponse[0]);
      }
      return responses.shift() ?? assert.fail(String(url));
    },
    async (ms) => {
      waits.push(ms);
      now += ms;
    },
  );
  const input = request();
  const execute = input.tools.execute;
  input.tools.execute = async (...args) => {
    executions++;
    return execute(...args);
  };
  const budget = turnBudget({ now: () => new Date(now) }, input.budget.caller);
  assert.deepEqual(
    await driver.runTurn({ ...input, budget }, () => {}),
    success,
  );
  assert.deepEqual(payloads, [toolResult, toolResult]);
  assert.equal(executions, 1);
  assert.deepEqual(waits, [200, 400, 800, 1000, 1000, 200, 200]);
});

test("Harborwall saves and stops a turn on question, revocation, timeout or exhausted throttling", async () => {
  for (const [scenario, expected] of [
    ["question", "agent_failed"],
    ["key_revoked", "agent_key_required"],
    ["turn_timeout", "limit_reached"],
    ["rate_limited", "agent_rate_limited"],
    ["invalid_api_key", "agent_key_required"],
  ] as const) {
    let stopped = false;
    let saved: AgentProgress | undefined;
    const driver = scriptedTurn(
      (url) => {
        if (url.pathname.endsWith("/stop")) {
          stopped = true;
          assert.equal(saved?.event, scenario === "rate_limited" ? 0 : 1);
          return Response.json(error("internal_error"), { status: 500 });
        }
        if (scenario === "rate_limited" || scenario === "invalid_api_key")
          return Response.json(error(scenario), {
            status: scenario === "rate_limited" ? 429 : 401,
          });
        return Response.json(page(1, scenario));
      },
      async () => assert.fail("No time remains for this pause"),
    );
    const input = request();
    const budget = {
      ...input.budget,
      clock: { now: () => new Date(0) },
      deadline: 100,
    };
    assert.equal(
      (
        await driver.runTurn({ ...input, budget }, (next) => {
          saved = next;
        })
      ).status,
      expected,
      scenario,
    );
    assert.equal(stopped, scenario !== "invalid_api_key", scenario);
  }
});

test("a fresh turn replays retained text, card and unknown events after an expired cursor", async () => {
  const saved: number[] = [];
  const driver = scriptedTurn((url) => {
    if (url.pathname === chatPath) return Response.json(snapshot("completed"));
    if (url.search)
      return Response.json(error("cursor_expired"), { status: 410 });
    const { events } = page(1, "text_delta", "card", "status", "completed");
    const unknown = events[2];
    assert.ok(unknown);
    events[2] = {
      ...unknown,
      event: { type: "future_event" },
    };
    return Response.json({ events });
  });
  assert.deepEqual(
    await driver.runTurn(request(), (next) => {
      saved.push(next.event);
    }),
    success,
  );
  assert.deepEqual(saved, [0, 0, 1, 2, 3, 4]);
});

test("an optional tool acknowledgement preserves accepted endTurn through poll failure and deadline", async () => {
  for (const fails of [true, false]) {
    const deadline = new AbortController();
    let stopped = false;
    let polled = false;
    const driver = scriptedTurn((url) => {
      if (url.pathname.endsWith("/stop")) {
        stopped = true;
        return Response.json(valid.stopResponse[0]);
      }
      if (url.pathname === toolPath) {
        const { endedTurn: _ended, ...ack } =
          valid.toolResultResponse[0] ?? assert.fail();
        return Response.json(ack);
      }
      if (url.search === "?afterEventId=0")
        return Response.json(page(1, "text_delta", "tool_call"));
      polled = true;
      if (!fails) deadline.abort();
      return Response.json(error("internal_error"), { status: 500 });
    });
    const input = request();
    const budget = { ...input.budget, signal: deadline.signal };
    assert.deepEqual(
      await driver.runTurn({ ...input, budget }, () => {}),
      success,
    );
    assert.ok(polled && stopped);
  }
});

test("a rejected tool sends ok:false, and text after tools starts a new reply", async () => {
  const bodies: unknown[] = [];
  const replies: string[] = [];
  const driver = scriptedTurn(async (url, init) => {
    if (url.pathname.includes("/tool-results/")) {
      bodies.push(await new Response(init?.body).json());
      return Response.json({
        ...valid.toolResultResponse[0],
        endedTurn: false,
      });
    }
    const { events } = page(
      1,
      "text_delta",
      "tool_call",
      "text_delta",
      "tool_call",
      "text_delta",
      "completed",
    );
    const [firstText, badCall, secondText, goodCall, finalText] = events;
    assert.ok(firstText && badCall && secondText && goodCall && finalText);
    events[1] = { ...badCall, event: { ...call, name: "unknown" } };
    events[2] = {
      ...secondText,
      event: { type: "text_delta", turnId: turn, delta: "Second" },
    };
    events[3] = {
      ...goodCall,
      event: { ...call, callId: "another-call" },
    };
    events[4] = {
      ...finalText,
      event: { type: "text_delta", turnId: turn, delta: "Final" },
    };
    return Response.json({ events });
  });
  const input = request();
  const tools = {
    ...input.tools,
    async execute(_name: string, _args: unknown, context: { reply: string }) {
      replies.push(context.reply);
      return { output, endTurn: false };
    },
  };
  assert.deepEqual(await driver.runTurn({ ...input, tools }, () => {}), {
    ...success,
    reply: "Final",
  });
  assert.deepEqual(replies, ["Second"]);
  const refused = valid.toolResultRequest.find((row) => !row.ok);
  assert.deepEqual(bodies, [
    { ...refused, error: "invalid_arguments" },
    { ok: true, result: output },
  ]);
});

test("lost start replies leave a chat position that can find and stop the active turn", async () => {
  let lost = 0;
  let now = 0;
  let stopped = false;
  let saved: AgentProgress | undefined;
  const driver = createHarborwallDriver(
    options,
    async (url) => {
      switch (new URL(String(url)).pathname) {
        case `${api}/capabilities`:
          return Response.json(pin(capability));
        case chatPath:
          return Response.json(
            snapshot(lost && !stopped ? "running" : stopped ? "stopped" : null),
          );
        case `${chatPath}/turns`:
          lost++;
          throw new TypeError("Fixture lost reply");
        case `${chatPath}/turns/${turn}/stop`:
          stopped = true;
          return Response.json(valid.stopResponse[0]);
        default:
          return assert.fail(String(url));
      }
    },
    async (ms) => {
      now += ms;
    },
  );
  const input = request();
  const budget = {
    ...input.budget,
    clock: { now: () => new Date(now) },
    deadline: 250,
  };
  await assert.rejects(
    driver.runTurn({ ...input, resume, budget }, (next) => {
      saved = next;
    }),
    /unreachable/,
  );
  assert.equal(lost, 2);
  assert.ok(saved?.kind === "chat");
  const state = await driver.settle(saved);
  assert.ok(state.kind === "active");
  assert.equal(state.progress.turn, turn);
  await driver.stop(state.progress);
  assert.ok(stopped);
});

test("the stored turn is replaced, then the same submission and tool answer survive temporary failures", async (context) => {
  const payloads: unknown[] = [];
  const results: unknown[] = [];
  const waits: number[] = [];
  let reads = 0;
  let polls = 0;
  let requestTimeout = new AbortController();
  const timeout = AbortSignal.timeout;
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (milliseconds !== modelCallTimeoutMs) return timeout(milliseconds);
    requestTimeout = new AbortController();
    return requestTimeout.signal;
  });
  const missing = { ...resume, chat: "gone", event: 99 };
  const driver = createHarborwallDriver(
    options,
    async (url, init) => {
      const path = new URL(String(url));
      if (path.pathname === `${api}/capabilities`)
        return Response.json(pin(capability));
      if (path.pathname === `${api}/conversations/gone`)
        return Response.json(error("not_found"), { status: 404 });
      if (path.pathname === `${api}/conversations`)
        return Response.json(snapshot(null));
      if (path.pathname === `${chatPath}/turns`) {
        payloads.push(await new Response(init?.body).json());
        return payloads.length === 1
          ? Response.json(error("turn_in_progress"), { status: 409 })
          : Response.json(created);
      }
      if (path.pathname === chatPath) {
        if (++reads === 1) throw new TypeError("Lost conversation response");
        return Response.json(snapshot("running"));
      }
      if (path.pathname === toolPath) {
        results.push(await new Response(init?.body).json());
        if (results.length === 1) throw new TypeError("Lost accepted result");
        if (results.length === 2)
          return new Response("gateway", { status: 502 });
        return Response.json(valid.toolResultResponse[0]);
      }
      if (++polls === 1) {
        assert.equal(path.search, "?afterEventId=0");
        return new Response("gateway", { status: 503 });
      }
      if (polls === 2)
        return new Response(
          new ReadableStream({
            pull() {
              requestTimeout.abort(
                new DOMException("Fixture body stall", "TimeoutError"),
              );
            },
          }),
        );
      if (polls === 3)
        return Response.json(error("cursor_expired"), { status: 410 });
      if (polls === 4) return Response.json(page(1, "text_delta", "tool_call"));
      return Response.json(page(3, "tool_ended_turn"));
    },
    async (ms) => {
      waits.push(ms);
    },
  );
  assert.deepEqual(
    await driver.runTurn({ ...request(), resume: missing }, () => {}),
    success,
  );
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[0], payloads[1]);
  assert.deepEqual(results, [toolResult, toolResult, toolResult]);
  assert.deepEqual(waits, [200, 400, 800, 1000, 200, 400]);
});

test("a terminal tool without new text keeps the earlier reply and receives an empty tool context", async () => {
  const contexts: string[] = [];
  const input = request();
  const tools = {
    ...input.tools,
    async execute(_name: string, _args: unknown, { reply }: { reply: string }) {
      contexts.push(reply);
      return { output, endTurn: contexts.length === 2 };
    },
  };
  const driver = scriptedTurn((url) => {
    if (url.pathname.includes("/tool-results/"))
      return Response.json({
        ...valid.toolResultResponse[0],
        endedTurn: contexts.length === 2,
      });
    const { events } = page(
      1,
      "text_delta",
      "tool_call",
      "tool_call",
      "tool_ended_turn",
    );
    const second = events[2] ?? assert.fail();
    events[2] = { ...second, event: { ...second.event, callId: "next-call" } };
    return Response.json({ events });
  });
  assert.deepEqual(
    await driver.runTurn({ ...input, tools }, () => {}),
    success,
  );
  assert.deepEqual(contexts, ["Hello", ""]);
});

test("a terminal tool with no text returns a string reply", async () => {
  const driver = scriptedTurn((url) => {
    if (url.pathname === toolPath)
      return Response.json(valid.toolResultResponse[0]);
    return Response.json(page(1, "tool_call", "tool_ended_turn"));
  });
  assert.deepEqual(await driver.runTurn(request(), () => {}), {
    ...success,
    reply: "",
  });
});
