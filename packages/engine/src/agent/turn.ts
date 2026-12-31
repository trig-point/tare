import { randomUUID } from "node:crypto";
import { readGroceryBatch } from "../grocery/batch-store.ts";
import type { GrocyConfig } from "../grocy/config.ts";
import type { createGroceryClient } from "../grocy/grocery.ts";
import {
  type OperationDependencies,
  type OperationIdentity,
  operationPerson,
} from "../operations/registry.ts";
import { budgetAdapters } from "./budget.ts";
import {
  type AgentToolInput,
  type AgentToolName,
  groceryToolSchemas,
} from "./client.ts";
import type { AgentTurnResult } from "./contract.ts";
import { type AgentMessage, turnBudget } from "./driver.ts";
import { createAgentDriver } from "./own-key-driver.ts";
import {
  agentEgress,
  agentUnavailable,
  resolveAgentSettings,
} from "./settings.ts";
import { runTool, type ToolContext } from "./tools.ts";

const instructions =
  "You fill in a grocery batch. Use the tools on the numbered lines; never invent nutrition, ids or barcodes. Answer in one or two short sentences.";

export interface AgentTurnInput {
  deps: OperationDependencies;
  identity: OperationIdentity;
  owner: { userId: number; config: GrocyConfig };
  grocery: ReturnType<typeof createGroceryClient>;
  /** The batch the caller was shown; null when it saw none. */
  batchId: number | null;
  messages: readonly AgentMessage[];
  signal: AbortSignal;
  fetcher?: typeof fetch;
}

/** Runs one bounded turn. Every write is already stored, so the next turn resumes from the batch. */
export async function runAgentTurn(
  input: AgentTurnInput,
): Promise<AgentTurnResult> {
  const { deps, signal: callerSignal } = input;
  const { config, clock } = deps;
  const progress = new Set<number>();
  const finish = (
    status: AgentTurnResult["status"],
    reply = "",
    limit: AgentTurnResult["limit"] = null,
  ): AgentTurnResult => ({
    status,
    reply,
    limit,
    progress: [...progress].sort((left, right) => left - right),
  });
  const { model: agentModel, view } = resolveAgentSettings(
    deps,
    operationPerson(input.identity).id,
  );
  if (!agentModel) return finish(agentUnavailable(view));

  const budget = turnBudget(clock, callerSignal);
  const unsafe = agentEgress(config, agentModel);
  const driver = createAgentDriver(agentModel, unsafe, input.fetcher);
  const context: ToolContext = {
    deps: deps.lookup ? { ...deps, lookup: budgetAdapters(deps.lookup) } : deps,
    identity: input.identity,
    owner: input.owner,
    grocery: input.grocery,
    call: { signal: budget.signal, vendorCalls: {}, unsafeEgress: unsafe },
    progress,
  };
  const readBatch = () =>
    readGroceryBatch(deps.database, {
      ...input.owner,
      clock,
      timezone: config.timezone,
    }).batch;
  const batch = readBatch();
  if ((batch?.id ?? null) !== input.batchId) return finish("batch_changed");
  const lines = (batch?.lines ?? []).map(({ number, draft, lifecycle }) => ({
    line: number,
    name: draft.name ?? null,
    state: lifecycle,
  }));
  const { status, reply, limit } = await driver.runTurn(
    {
      messageId: randomUUID(),
      instructions,
      context: `Lines: ${JSON.stringify(lines)}`,
      tools: {
        ...groceryToolSchemas,
        execute: async (name, toolInput, { signal }) => ({
          output: await runTool(
            { ...context, call: { ...context.call, signal } },
            name as AgentToolName,
            toolInput as AgentToolInput<AgentToolName>,
          ),
          endTurn: false,
        }),
        // Same tick as the tool's own read, so another tab cannot swap the batch between them.
        check: () =>
          (readBatch()?.id ?? null) === input.batchId ? null : "batch_changed",
      },
      messages: input.messages,
      budget,
    },
    () => {},
  );
  return finish(status, reply, limit);
}
