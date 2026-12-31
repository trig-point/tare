import { randomUUID } from "node:crypto";
import { sameName } from "@tare/nutrition";
import { addReceiptLines, readGroceryBatch } from "../grocery/batch-store.ts";
import { suggestedName } from "../grocery/draft-name.ts";
import { resolveGrocyOwner } from "../grocy/config.ts";
import { createGroceryClient } from "../grocy/grocery.ts";
import { OperationError, operationPerson } from "../operations/registry.ts";
import { budgetAdapters } from "./budget.ts";
import { defaultContextBytes, packChatContext } from "./context.ts";
import { assertChatDefinition } from "./definition.ts";
import {
  type AgentDriver,
  type AgentMessage,
  type AgentTurnOutcome,
  turnBudget,
} from "./driver.ts";
import type { FoodTurnRow } from "./food-contract.ts";
import {
  type FoodToolContext,
  foodTools,
  noClaims,
  readRow,
  type SentRow,
} from "./food-tools.ts";
import { createAgentDriver } from "./own-key-driver.ts";
import { chatInstructions } from "./prompt.ts";
import {
  type AgentToolInput,
  type AgentToolName,
  addLinesName,
  chatToolSchemas,
  groceryToolName,
} from "./registry.ts";
import {
  agentEgress,
  agentUnavailable,
  resolveAgentSettings,
} from "./settings.ts";
import { runTool } from "./tools.ts";

export function readRows(
  deps: FoodToolContext["deps"],
  person: Parameters<typeof readRow>[1],
  rows: readonly SentRow[],
) {
  const claims = noClaims();
  return rows.map((row) => readRow(deps, person, row, claims));
}

export type ChatTurnInput = FoodToolContext & {
  messages: readonly AgentMessage[];
  rows?: readonly SentRow[];
  batchId?: number | null;
  fetcher?: typeof fetch;
  driver?: AgentDriver;
  grocery?: ReturnType<typeof createGroceryClient>;
};

// At the row and line caps, six JSON bytes per code unit still fit in 32 KiB.
const compactTextLength = 48;

function cardSummary(rows: readonly FoodTurnRow[]) {
  return rows.map(({ words, reference, servings, food, dish }) => ({
    words,
    reference,
    servings,
    name: food?.name ?? null,
    ...(dish && {
      dish: {
        place: dish.place,
        dish: dish.dish,
        low: dish.low,
        high: dish.high,
        ate: dish.ate,
        of: dish.of,
      },
    }),
  }));
}

export async function runChatTurn(input: ChatTurnInput) {
  const { deps, identity, messages } = input;
  const { database, config, clock } = deps;
  const progress = new Set<number>();
  const finish = (status: AgentTurnOutcome["status"]) => ({
    status,
    reply: "",
    limit: null,
    rows: [],
    progress: [],
  });
  const person = operationPerson(identity);
  const { model, view } = resolveAgentSettings(deps, person.id);
  const unsafeText = agentEgress(config, model);
  const driver =
    input.driver ??
    (model && createAgentDriver(model, unsafeText, input.fetcher));
  if (!driver) return finish(agentUnavailable(view));
  const definitionHash = assertChatDefinition(driver.definitionHash);

  const budget = turnBudget(
    clock,
    input.call.signal ?? new AbortController().signal,
  );
  const carried = readRows(deps, person, input.rows ?? []);
  const food = foodTools(
    {
      deps,
      identity,
      call: { signal: budget.signal, unsafeEgress: unsafeText },
    },
    carried,
  );
  const owner = () =>
    config.grocy && resolveGrocyOwner(database, config.grocy) === person.id
      ? { userId: person.id, config: config.grocy }
      : null;
  const timing = { clock, timezone: config.timezone };
  const readBatch = (access: NonNullable<ReturnType<typeof owner>>) =>
    readGroceryBatch(database, { ...access, ...timing }).batch;
  const access = owner();
  const initial = access ? readBatch(access) : null;
  let batchId = initial?.id ?? null;
  const check = (): "batch_changed" | null => {
    const current = owner();
    return ((current ? readBatch(current)?.id : null) ?? null) === batchId
      ? null
      : "batch_changed";
  };
  if (input.batchId !== undefined && batchId !== input.batchId)
    return finish("batch_changed");

  const card = cardSummary(carried);
  const lines = (initial?.lines ?? []).map(({ number, draft, lifecycle }) => ({
    line: number,
    name: draft.name ?? null,
    state: lifecycle,
  }));
  const summarize = (compact = false) => {
    const encode = (value: unknown) =>
      JSON.stringify(value, (_key, field: unknown) =>
        compact && typeof field === "string"
          ? field.slice(0, compactTextLength)
          : field,
      );
    return `Current rows: ${encode(card)}\nLines: ${encode(lines)}`;
  };
  const summary = summarize();
  if (unsafeText(summary)) return finish("agent_failed");
  const byteLimit = driver.contextByteLimit ?? defaultContextBytes;
  const latest = messages.at(-1);
  const context = packChatContext(
    Buffer.byteLength(summary) <= byteLimit ? summary : summarize(true),
    messages.slice(0, -1),
    byteLimit,
  );
  if (
    !latest ||
    context === null ||
    unsafeText(context) ||
    unsafeText(latest.content)
  )
    return finish("agent_failed");
  const groceryDeps = deps.lookup
    ? { ...deps, lookup: budgetAdapters(deps.lookup) }
    : deps;
  const vendorCalls = {};
  let proposedFood = false;

  const result = await driver.runTurn(
    {
      messageId: randomUUID(),
      definitionHash,
      instructions: chatInstructions,
      context,
      messages: [latest],
      tools: {
        ...chatToolSchemas,
        skipAfterRefusal: "propose_entries",
        ...(input.batchId !== undefined && { check }),
        async execute(name, toolInput, { reply, signal }) {
          const done = (output: object, endTurn = false) => ({
            output,
            endTurn,
          });
          if (proposedFood) return done({ error: "not_run" });
          const schema = Object.hasOwn(chatToolSchemas.schemas, name)
            ? chatToolSchemas.schemas[name]
            : undefined;
          const parsed = schema?.safeParse(toolInput);
          if (!parsed?.success) return done({ error: "invalid_arguments" });
          if (name === "propose_entries") {
            const error = food.propose(parsed.data as object, reply);
            proposedFood = error === null;
            return done(error ?? { accepted: true }, proposedFood);
          }
          if (name === "search_foods")
            return done(await food.search(parsed.data as object, signal));

          const access = owner();
          if (!access)
            return done({
              error: config.grocy ? "grocery_not_found" : "pantry_disabled",
            });
          const batch = readBatch(access);
          if ((batch?.id ?? null) !== batchId)
            return done({ error: "grocery_batch_changed" });
          try {
            if (name === addLinesName) {
              const names = (parsed.data as { names: string[] }).names.map(
                (name) => suggestedName(name).name,
              );
              if (!names.every((name) => name !== undefined))
                return done({ error: "invalid_grocery_name" });
              if (batch?.connection === "changed")
                return done({ error: "grocery_connection_changed" });
              const previous = batch?.lines ?? [];
              const lines: { name: string }[] = [];
              const existing = new Set<number>();
              const repeated: string[] = [];
              for (const name of names) {
                const match = previous.find(
                  (line) =>
                    line.state === "draft" &&
                    line.draft.name &&
                    sameName(line.draft.name, name),
                );
                if (match) existing.add(match.number);
                else if (lines.some((line) => sameName(line.name, name)))
                  repeated.push(name);
                else lines.push({ name });
              }
              if (!lines.length)
                return done({ lines: [], existing: [...existing] });
              signal.throwIfAborted();
              const { batch: saved } = addReceiptLines(database, {
                ...access,
                ...timing,
                batchId,
                batchRevision: batch?.revision ?? null,
                lines,
                unsafeText,
              });
              batchId = saved.id;
              const previousNumbers = new Set(
                previous.map(({ number }) => number),
              );
              const added = saved.lines.filter(
                ({ number }) => !previousNumbers.has(number),
              );
              for (const { number, draft } of added) {
                progress.add(number);
                const savedName = draft.name;
                if (
                  savedName &&
                  repeated.some((name) => sameName(name, savedName))
                )
                  existing.add(number);
              }
              return done({
                lines: added.map(({ number }) => number),
                existing: [...existing],
              });
            }
            const groceryName = groceryToolName(name);
            if (!groceryName) return done({ error: "unknown_tool" });
            return done(
              await runTool(
                {
                  deps: groceryDeps,
                  identity,
                  owner: access,
                  progress,
                  grocery:
                    input.grocery ??
                    createGroceryClient({
                      config: access.config,
                      ownerId: person.id,
                    }),
                  call: { signal, vendorCalls, unsafeEgress: unsafeText },
                },
                groceryName,
                parsed.data as AgentToolInput<AgentToolName>,
              ),
            );
          } catch (error) {
            if (!(error instanceof OperationError)) throw error;
            return done({ error: error.code });
          }
        },
      },
      budget,
    },
    () => {},
  );
  const answer = {
    ...result,
    rows: result.status === "ok" ? food.proposed() : [],
    progress: [...progress].sort((left, right) => left - right),
  };
  return unsafeText(JSON.stringify(answer)) ? finish("agent_failed") : answer;
}
