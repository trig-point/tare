#!/usr/bin/env node
// Real-provider gate for the grocery agent client: set the three TARE_AGENT_MODEL settings and run it.
import {
  agentCompletion,
  assistantMessage,
  groceryToolSchemas,
  toolMessage,
} from "../src/agent/client.ts";
import { parseReasoningEffort } from "../src/config.ts";
import { createEgressPredicate } from "../src/pantry/egress.ts";

const env = (name: string) => process.env[name]?.trim() ?? "";
const settings = {
  baseURL: env("TARE_AGENT_MODEL_BASE_URL"),
  model: env("TARE_AGENT_MODEL"),
  apiKey: env("TARE_AGENT_MODEL_API_KEY"),
  reasoningEffort: parseReasoningEffort(
    env("TARE_AGENT_MODEL_REASONING_EFFORT"),
  ),
};
if (!settings.baseURL || !settings.model || !settings.apiKey) {
  console.error(
    "FAIL setup: set TARE_AGENT_MODEL_BASE_URL, TARE_AGENT_MODEL and TARE_AGENT_MODEL_API_KEY",
  );
  process.exit(1);
}
const unsafe = createEgressPredicate(settings.apiKey);
const complete = (messages: unknown[]) =>
  agentCompletion(
    settings,
    groceryToolSchemas,
    messages,
    unsafe,
    AbortSignal.timeout(60_000),
    60_000,
  );
const maxRounds = 5;

// Same message shapes as the turn loop, to exercise a carried thought signature.
async function textReply() {
  const result = await complete([
    { role: "user", content: "Reply with the single word ready." },
  ]);
  if (result.status !== "ok" || result.calls.length > 0 || !result.reply)
    return `status ${result.status}`;
}

async function toolRoundTrip() {
  const conversation: unknown[] = [
    {
      role: "user",
      content:
        "Lines: 1 Example oat drink, 2 Example rice cakes. Call find_food for line 1, wait for its result, then call search_online for line 2, then say done.",
    },
  ];
  let modelCalls = 0;
  let toolCalls = 0;
  for (; modelCalls < maxRounds; ) {
    modelCalls++;
    const result = await complete(conversation);
    if (result.status !== "ok")
      return `model call ${modelCalls}: ${result.status}`;
    if (result.calls.length === 0)
      return result.reply && modelCalls >= 2 && toolCalls >= 2
        ? undefined
        : `finished after ${modelCalls} model calls and ${toolCalls} tool calls`;
    conversation.push(assistantMessage(result.reply, result.calls));
    for (const { wire } of result.calls) {
      toolCalls++;
      conversation.push(
        toolMessage(wire.id, { outcome: "match", foods: ["Example product"] }),
      );
    }
  }
  return "no final reply";
}

let failed = false;
for (const [name, run] of [
  ["text reply", textReply],
  ["tool round trip", toolRoundTrip],
] as const) {
  const problem = await run().catch((error: unknown) =>
    error instanceof Error ? error.name : "error",
  );
  failed ||= problem !== undefined;
  console.log(
    `${problem === undefined ? "PASS" : "FAIL"} ${name}${problem ? `: ${problem}` : ""}`,
  );
}
process.exit(failed ? 1 : 0);
