import assert from "node:assert/strict";
import { z } from "zod";
import { agentLimits } from "../src/agent/contract.ts";
import {
  type AgentProgress,
  type AgentTurnProgress,
  type AgentTurnRequest,
  turnBudget,
} from "../src/agent/driver.ts";
import { createAgentDriver } from "../src/agent/own-key-driver.ts";
import { loadConfig } from "../src/config.ts";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { test } from "./support/hang-ceiling.ts";
import { fakeRemoteDriver } from "./support/remote-agent.ts";

const config = loadConfig({
  DATABASE_URL: ":memory:",
  TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
  TARE_AGENT_MODEL: "fixture-model",
  TARE_AGENT_MODEL_API_KEY: "invented-agent-placeholder",
});
const model = config.agentModel;
assert.ok(model);
const unsafe = configuredEgressPredicate(config);
const schemas = { example: z.strictObject({ value: z.string() }) };
const call = (id: string, args = '{"value":"fixture"}') => ({
  id,
  type: "function",
  function: { name: "example", arguments: args },
});
const envelope = (reply: string, ...calls: ReturnType<typeof call>[]) =>
  Response.json({
    choices: [
      {
        finish_reason: calls.length ? "tool_calls" : "stop",
        message: {
          role: "assistant",
          content: reply,
          ...(calls.length && { tool_calls: calls }),
        },
      },
    ],
  });
const request = (
  execute: AgentTurnRequest["tools"]["execute"],
  messageId = "first-message",
): AgentTurnRequest => ({
  messageId,
  instructions: "Fixed instructions.",
  context: "Current context.",
  messages: [{ role: "user", content: "Example request" }],
  tools: { schemas, parameters: schemas, execute },
  budget: turnBudget({ now: () => new Date() }, new AbortController().signal),
});
const turnProgress = (
  progress: AgentProgress | undefined,
): AgentTurnProgress => {
  assert.ok(progress?.kind === "turn");
  return progress;
};

for (const kind of ["own-key", "remote"] as const) {
  const setup = () => {
    const remote = fakeRemoteDriver();
    const systems: unknown[][] = [];
    const own = createAgentDriver(model, unsafe, async (_url, init) => {
      const body = await new Response(init?.body).json();
      if (body.tools[0].function.name === "connection_check") {
        return envelope("", {
          ...call("check", "{}"),
          function: { name: "connection_check", arguments: "{}" },
        });
      }
      systems.push(
        body.messages.filter(({ role }: { role: string }) => role === "system"),
      );
      return envelope("", call("example-call"));
    });
    return {
      driver: kind === "own-key" ? own : remote.driver,
      systems,
      remote,
    };
  };

  test(`${kind}: saves progress before a tool, settles, and reuses a message id`, async () => {
    const { driver, systems, remote } = setup();
    let saved: AgentProgress | undefined;
    const save = async (progress: AgentProgress) => {
      await Promise.resolve();
      saved = progress;
    };
    let calls = 0;
    const input = request(async (_name, payload) => {
      calls++;
      const position = turnProgress(saved);
      assert.ok(position.event > 0);
      assert.deepEqual(await driver.settle(position), {
        kind: "active",
        progress: position,
      });
      assert.deepEqual(payload, { value: "fixture" });
      return { output: { taken: true }, endTurn: true };
    });
    await driver.test();
    const outcome = await driver.runTurn(input, save);
    assert.deepEqual(outcome, { status: "ok", reply: "", limit: null });
    const progress = turnProgress(saved);
    assert.deepEqual(await driver.settle(progress), {
      kind: "finished",
      progress,
      outcome,
    });
    assert.deepEqual(
      await driver.runTurn({ ...input, resume: progress }, save),
      outcome,
    );
    assert.equal(calls, 1);
    const second = await driver.runTurn(
      {
        ...input,
        messageId: "second-message",
        context: "Updated context.",
        messages: [
          ...input.messages,
          { role: "user", content: "Next request" },
        ],
        resume: progress,
      },
      save,
    );
    assert.deepEqual(second, outcome);
    const latest = turnProgress(saved);
    assert.equal(latest.chat, progress.chat);
    assert.notEqual(latest.turn, progress.turn);
    assert.ok(latest.event > progress.event);
    assert.equal(calls, 2);
    if (kind === "own-key")
      assert.deepEqual(systems, [
        [{ role: "system", content: "Fixed instructions. Current context." }],
        [{ role: "system", content: "Fixed instructions. Updated context." }],
      ]);
    else {
      assert.deepEqual(remote.history(latest.chat), [
        "Example request",
        "Next request",
      ]);
      assert.deepEqual(remote.contexts, [
        "Current context.",
        "Updated context.",
      ]);
    }
    await driver.deleteChat(latest.chat);
    assert.deepEqual(await driver.settle(latest), { kind: "missing" });
  });

  test(`${kind}: stop aborts the active tool and settles the stopped turn`, async () => {
    const { driver } = setup();
    const started = Promise.withResolvers<AbortSignal>();
    let progress: AgentProgress | undefined;
    const running = driver.runTurn(
      request((_name, _input, { signal }) => {
        started.resolve(signal);
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      }),
      (saved) => {
        progress = saved;
      },
    );
    const signal = await started.promise;
    const active = turnProgress(progress);
    const blocked = await driver.runTurn(
      {
        ...request(async () => {
          assert.fail("a second turn in the same chat ran a tool");
        }, "overlapping-message"),
        resume: active,
      },
      () => {},
    );
    assert.equal(blocked.status, "agent_failed");
    await driver.stop(active);
    assert.equal(signal.aborted, true);
    const outcome = await running;
    assert.equal(outcome.status, "aborted");
    assert.deepEqual(await driver.settle(active), {
      kind: "finished",
      progress,
      outcome,
    });
  });
}

test("endTurn preserves the accepted result across sibling calls and turn limits", async () => {
  for (const limit of ["none", "tool_calls", "turn_time"] as const) {
    let requests = 0;
    let now = 0;
    const driver = createAgentDriver(model, unsafe, async (_url, init) => {
      if (++requests === 1)
        return envelope("", call("bad", "{"), call("valid"));
      const body = await new Response(init?.body).json();
      assert.deepEqual(
        body.messages
          .filter(({ role }: { role: string }) => role === "tool")
          .map(({ content }: { content: string }) => JSON.parse(content)),
        [{ error: "invalid_arguments" }, { value: "fixture" }],
      );
      const siblings = limit === "tool_calls" ? agentLimits.toolCalls - 2 : 1;
      return envelope(
        "Updated",
        call("end", '{"value":"end"}'),
        ...Array.from({ length: siblings }, (_, index) =>
          call(`sibling-${index}`),
        ),
      );
    });
    const executed: string[] = [];
    const input = request(async (_name, payload) => {
      const { value } = schemas.example.parse(payload);
      executed.push(value);
      if (value === "end" && limit === "turn_time") now += agentLimits.turnMs;
      return { output: { value }, endTurn: value === "end" };
    });
    input.budget = turnBudget(
      { now: () => new Date(now) },
      input.budget.caller,
    );
    const outcome = await driver.runTurn(input, () => {});
    const siblings = {
      none: 1,
      tool_calls: agentLimits.toolCalls - 3,
      turn_time: 0,
    };
    assert.deepEqual(
      executed,
      ["fixture", "end", ...Array(siblings[limit]).fill("fixture")],
      limit,
    );
    assert.deepEqual(
      outcome,
      { status: "ok", reply: "Updated", limit: null },
      limit,
    );
    assert.equal(requests, 2, limit);
  }
});

test("fake remote retries a lost start and a lost tool reply without repeating the tool", async () => {
  const { driver, faults, history, accepted } = fakeRemoteDriver();
  faults.loseStart = true;
  faults.loseResult = true;
  let progress: AgentProgress | undefined;
  const save = (value: AgentProgress) => {
    progress = value;
  };
  let calls = 0;
  const input = request(async () => {
    calls++;
    return { output: { taken: true }, endTurn: false };
  });
  await assert.rejects(driver.runTurn(input, save), /start reply lost/);
  assert.equal(progress?.kind, "chat");
  await assert.rejects(
    driver.runTurn({ ...input, resume: progress }, save),
    /tool reply lost/,
  );
  assert.equal(turnProgress(progress).event, 1);
  const outcome = await driver.runTurn({ ...input, resume: progress }, save);
  assert.deepEqual(outcome, { status: "ok", reply: "Updated", limit: null });
  assert.equal(calls, 1);
  assert.deepEqual(accepted, [{ taken: true }]);
  assert.deepEqual(history(turnProgress(progress).chat), ["Example request"]);
});

test("fake remote expires an open tool call before the result can settle it", async () => {
  const { driver, faults } = fakeRemoteDriver();
  const outcome = await driver.runTurn(
    request(async () => {
      faults.expireCall = true;
      return { output: { taken: true }, endTurn: true };
    }),
    () => {},
  );
  assert.deepEqual(outcome, { status: "agent_failed", reply: "", limit: null });
});
