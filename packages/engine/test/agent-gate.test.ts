import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreGate } from "../scripts/chat-gate.mts";
import { packChatContext } from "../src/agent/context.ts";
import {
  assertChatDefinition,
  buildDefinition,
} from "../src/agent/definition.ts";
import { turnBudget } from "../src/agent/driver.ts";
import { createAgentDriver } from "../src/agent/own-key-driver.ts";
import { agentEgress } from "../src/agent/settings.ts";
import { loadConfig } from "../src/config.ts";

test("the model gate refuses a majority regression or failure on a new case", async () => {
  const config = loadConfig({
    DATABASE_URL: ":memory:",
    TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
    TARE_AGENT_MODEL: "fixture-model",
    TARE_AGENT_MODEL_API_KEY: "invented-agent-placeholder",
  });
  const { agentModel } = config;
  assert.ok(agentModel);
  for (const control of [
    { runs: "YYN YNN YNY", pass: false },
    { runs: "YNY YNY YNY", pass: true },
    { runs: "NNN YYY YNY", pass: false },
    { runs: "YYY YYY NNY", pass: false },
  ]) {
    const replies = [...control.runs.replaceAll(" ", "")];
    const driver = createAgentDriver(
      agentModel,
      agentEgress(config, agentModel),
      async () =>
        Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: replies.shift() },
            },
          ],
        }),
    );
    assert.ok(driver);
    const score = await scoreGate(
      [{ name: "old" }, { name: "new", newCase: true }],
      async () => {
        const result = await driver.runTurn(
          {
            messageId: String(replies.length),
            messages: [{ role: "user", content: "Example request" }],
            context: "",
            instructions: "Answer Y or N.",
            tools: {
              schemas: {},
              parameters: {},
              execute: async () => assert.fail(),
            },
            budget: turnBudget(
              { now: () => new Date() },
              new AbortController().signal,
            ),
          },
          () => {},
        );
        return result.status === "ok" && result.reply === "Y";
      },
    );
    assert.equal(score.pass, control.pass);
    assert.equal(replies.length, 0);
  }
});

test("the bundled definition matches the engine and an obsolete remote hash is refused", () => {
  assert.equal(assertChatDefinition(), buildDefinition().hash);
  assert.throws(() => assertChatDefinition("obsolete"), {
    code: "agent_definition_mismatch",
    issues: ["Import tare.harborwall.json in Harborwall."],
  });
});

test("the context keeps the card and lines before the newest whole messages within the byte limit", () => {
  const summary = "Current rows: []\nLines: []";
  const older = { role: "assistant", content: "🥣".repeat(20) } as const;
  const newest = { role: "user", content: "The example ñoquis" } as const;
  const one = packChatContext(summary, [newest], 128);
  assert.ok(one);
  assert.ok(one.startsWith(summary));
  assert.ok(one.endsWith(JSON.stringify(newest)));
  assert.equal(
    packChatContext(summary, [older, newest], Buffer.byteLength(one)),
    one,
  );
  assert.equal(
    packChatContext(summary, [newest], Buffer.byteLength(one) - 1),
    summary,
  );
  assert.equal(
    packChatContext(summary, [], Buffer.byteLength(summary) - 1),
    null,
  );
});
