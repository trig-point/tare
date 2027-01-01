import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  disposableDriver,
  printGate,
  scoreGate,
} from "../scripts/chat-gate.mts";
import {
  chatSummary,
  defaultContextBytes,
  packChatContext,
} from "../src/agent/context.ts";
import {
  assertChatDefinition,
  buildDefinition,
  definitionFile,
} from "../src/agent/definition.ts";
import { type AgentDriver, turnBudget } from "../src/agent/driver.ts";
import { foodRowCaps } from "../src/agent/food-contract.ts";
import { createAgentDriver } from "../src/agent/own-key-driver.ts";
import { agentEgress } from "../src/agent/settings.ts";
import { loadConfig } from "../src/config.ts";
import { batchLineLimit } from "../src/grocery/batch-store.ts";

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
        return {
          ...result,
          pass: result.status === "ok" && result.reply === "Y",
          toolNames: new Set<string>(),
        };
      },
    );
    assert.equal(score.pass, control.pass);
    assert.equal(replies.length, 0);
  }
});

test("the gate prints one failed turn per case and withholds a provider key", async (context) => {
  const key = "secret";
  const config = loadConfig({
    DATABASE_URL: ":memory:",
    TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
    TARE_AGENT_MODEL: "fixture-model",
    TARE_AGENT_MODEL_API_KEY: key,
  });
  const score = await scoreGate(
    [{ name: "fixture case" }],
    async (_example, variant) => ({
      pass: variant === "baseline",
      status: "ok",
      reply: `Example reply contains ${key}`,
      toolNames: new Set(["search_foods"]),
    }),
  );
  const lines = context.mock.method(console, "log", () => {});
  context.mock.method(console, "error", () => {});
  assert.equal(printGate(score, config), 1);
  assert.equal(lines.mock.calls.length, 1);
  const line = String(lines.mock.calls[0]?.arguments[0]);
  const detail = line.slice(line.indexOf("{"));
  assert.ok(!line.includes(key), "Diagnostics exposed the fixture credential");
  assert.deepEqual(JSON.parse(detail), {
    variant: "joined",
    status: "ok",
    reply: "[withheld]",
    tools: ["search_foods"],
  });
});

test("the bundled definition passes Harborwall's appDefinition schema", () => {
  // appDefinition from trig-point/cairn at 871e4c9acfb9254b53a0682dfd0a2cb15017e8fa.
  const fixture = new URL(
    "./fixtures/harborwall-v1/app-definition.schema.json",
    import.meta.url,
  );
  const schema = JSON.parse(readFileSync(fixture, "utf8"));
  const validate = new Ajv2020({ allErrors: true }).compile<
    ReturnType<typeof buildDefinition>
  >(schema);
  const definition: unknown = JSON.parse(readFileSync(definitionFile, "utf8"));
  assert.ok(validate(definition), JSON.stringify(validate.errors));
  const { sourceHash, ...hashedFields } = definition;
  assert.equal(
    sourceHash,
    createHash("sha256").update(JSON.stringify(hashedFields)).digest("hex"),
  );
  const proposal = definition.tools.find(
    ({ name }) => name === "propose_entries",
  );
  assert.ok(proposal);
  assert.equal(Object.hasOwn(proposal, "terminal"), false);
});

test("the bundled definition matches the engine and an obsolete remote hash is refused", () => {
  assert.equal(assertChatDefinition(), buildDefinition().sourceHash);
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

test("the compact context fits a full card and grocery batch", () => {
  const text = "\0".repeat(foodRowCaps.words);
  const row = { words: text, name: text, dish: { place: text, dish: text } };
  const card = Array(foodRowCaps.rows).fill(row);
  const lines = Array(batchLineLimit).fill({
    name: text,
    line: batchLineLimit,
    state: "unresolved",
  });
  assert.ok(Buffer.byteLength(chatSummary(card, lines)) > defaultContextBytes);
  const summary = chatSummary(card, lines, true);
  assert.ok(Buffer.byteLength(summary) <= defaultContextBytes);
});

test("a failed trial turn counts as one try and keeps an undeleted chat for a retry", async (context) => {
  context.mock.method(console, "error", () => {});
  const leftovers = new Set<string>();
  let reachable = false;
  const driver = disposableDriver(
    {
      async runTurn(_request, save) {
        await save({ kind: "chat", chat: "trial-chat", event: 0 });
        throw new Error("turn failed");
      },
      async deleteChat() {
        if (!reachable) throw new Error("offline");
      },
    } as Partial<AgentDriver> as AgentDriver,
    leftovers,
  );
  const turn = () =>
    driver.runTurn({} as Parameters<AgentDriver["runTurn"]>[0], () => {});
  assert.equal((await turn()).status, "agent_failed");
  assert.deepEqual([...leftovers], ["trial-chat"]);
  reachable = true;
  await turn();
  assert.equal(leftovers.size, 0);
});
