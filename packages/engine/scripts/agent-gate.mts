#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { sameName } from "@tare/nutrition";
import { runChatTurn } from "../src/agent/chat.ts";
import { buildDefinition } from "../src/agent/definition.ts";
import { turnBudget } from "../src/agent/driver.ts";
import { chatInstructions, groceryInstructions } from "../src/agent/prompt.ts";
import {
  chatToolSchemas,
  groceryPrefix,
  groceryToolSchemas,
} from "../src/agent/registry.ts";
import type { Config } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { readGroceryBatch } from "../src/grocery/batch-store.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import type { OperationDependencies } from "../src/operations/registry.ts";
import { insertAccount } from "../src/queries/insert-account.ts";
import { saveConnection } from "../src/queries/pantry/save-connection.ts";
import {
  type GateDrivers,
  gateMain,
  scoreGate,
  traceGateDriver,
} from "./chat-gate.mts";

const clock = { now: () => new Date() };
const groceryCases = [
  { name: "text reply", kind: "text" },
  { name: "tool round trip", kind: "round_trip" },
  { name: "purchases start a draft", kind: "purchase", newCase: true },
  { name: "meal and purchases", kind: "mixed", newCase: true },
] as const;

export function runGroceryGate(config: Config, drivers: GateDrivers) {
  return scoreGate(groceryCases, async ({ kind }, variant) => {
    const signal = new AbortController().signal;
    const { driver, toolNames } = traceGateDriver(drivers[variant]);
    if (kind === "text" || kind === "round_trip") {
      const joined = variant === "joined";
      const names = ["find_food", "search_online"].map((name) =>
        joined ? groceryPrefix + name : name,
      );
      const calls: unknown[][] = [];
      const result = await driver.runTurn(
        {
          messageId: randomUUID(),
          definitionHash: joined
            ? buildDefinition().sourceHash
            : driver.definitionHash,
          instructions: joined ? chatInstructions : groceryInstructions,
          context:
            'Current rows: []\nLines: [{"line":1,"name":"Example oat drink"},{"line":2,"name":"Example rice cakes"}]',
          messages: [
            {
              role: "user",
              content:
                kind === "text"
                  ? "Reply with the single word ready."
                  : `Call ${names[0]} for line 1, wait for its result, then call ${names[1]} for line 2, then say done.`,
            },
          ],
          tools: {
            ...(joined ? chatToolSchemas : groceryToolSchemas),
            async execute(name, input) {
              calls.push([name, (input as { line?: number }).line]);
              return {
                output: { outcome: "match", foods: ["Example product"] },
                endTurn: false,
              };
            },
          },
          budget: turnBudget(clock, signal),
        },
        () => {},
      );
      const pass =
        result.status === "ok" &&
        result.reply.trim() !== "" &&
        (kind === "text"
          ? calls.length === 0
          : JSON.stringify(calls) ===
            JSON.stringify([
              [names[0], 1],
              [names[1], 2],
            ]));
      return { ...result, pass, toolNames };
    }

    const { database, close } = openDatabase(":memory:");
    try {
      const grocy = {
        username: "example-person",
        url: "http://127.0.0.1:1/api",
        apiKey: "invented-pantry-placeholder",
      };
      const person = insertAccount(database, {
        username: grocy.username,
        password_hash: "example-hash",
        access_email: null,
        timezone: "UTC",
        is_admin: 0,
        created_at: clock.now().toISOString(),
      });
      if (!person) throw new Error("No fixture account");
      const owner = { config: grocy, userId: person.id };
      saveConnection(database, {
        user_id: person.id,
        username: grocy.username,
        url: grocy.url,
        generation: 1,
        reset_required: 0,
        fetch_started_at: null,
        last_success_at: null,
        error: null,
      });
      const result = await runChatTurn({
        deps: {
          clock,
          database,
          config: { ...config, grocy },
        } as OperationDependencies,
        identity: { person, credential: "session" },
        call: { signal },
        driver,
        grocery: createGroceryClient({
          config: grocy,
          ownerId: person.id,
          fetch: async () => Response.json([]),
        }),
        messages: [
          {
            role: "user",
            content:
              kind === "mixed"
                ? "I ate an example muffin and bought example oat drink and example rice cakes."
                : "I bought example oat drink and example rice cakes.",
          },
        ],
      });
      const lines = readGroceryBatch(database, { ...owner, clock }).batch
        ?.lines;
      const wanted = ["Example oat drink", "Example rice cakes"];
      const groceriesOk =
        lines?.length === wanted.length &&
        wanted.every((name) =>
          lines.some(
            (line) =>
              line.state === "draft" && sameName(line.draft.name ?? "", name),
          ),
        );
      const pass =
        result.status === "ok" &&
        groceriesOk === true &&
        (kind === "mixed"
          ? result.rows.length === 1 &&
            /muffin/i.test(result.rows[0]?.words ?? "")
          : result.rows.length === 0);
      return { ...result, pass, toolNames };
    } finally {
      close();
    }
  });
}

await gateMain(import.meta.url, runGroceryGate);
