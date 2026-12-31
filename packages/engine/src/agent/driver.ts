import type { z } from "zod";
import type { Clock } from "../logging/intake.ts";
import { type AgentTurnResult, agentLimits } from "./contract.ts";

export type AgentMessage = { role: "user" | "assistant"; content: string };
export type AgentChatReference = string;

export type AgentTurnProgress = {
  kind: "turn";
  chat: AgentChatReference;
  turn: string;
  event: number;
  reply?: string;
  replyComplete?: boolean;
  endTurnAccepted?: boolean;
  waitingForReply?: boolean;
};
export type AgentProgress =
  | { kind: "chat"; chat: AgentChatReference; event: number }
  | AgentTurnProgress;
export type SaveAgentProgress = (
  progress: AgentProgress,
) => void | Promise<void>;

export type AgentTurnOutcome = Pick<
  AgentTurnResult,
  "status" | "reply" | "limit"
>;
export type AgentSettlement =
  | { kind: "missing" | "unknown" }
  | { kind: "active"; progress: AgentTurnProgress }
  | {
      kind: "finished";
      progress: AgentTurnProgress;
      outcome: AgentTurnOutcome;
    };

export interface AgentToolSchemas {
  schemas: Record<string, z.ZodType>;
  parameters: Record<string, z.ZodType>;
  descriptions?: Record<string, string>;
}

export interface AgentToolResult {
  output: object;
  endTurn: boolean;
}

export interface AgentToolSet extends AgentToolSchemas {
  execute(
    name: string,
    input: unknown,
    context: { callId: string; reply: string; signal: AbortSignal },
  ): Promise<AgentToolResult>;
  check?(): AgentTurnOutcome["status"] | null;
  skipAfterRefusal?: string;
}

export interface AgentTurnRequest {
  messageId: string;
  definitionHash?: string;
  resume?: AgentProgress;
  messages: readonly AgentMessage[];
  instructions: string;
  context: string;
  tools: AgentToolSet;
  budget: ReturnType<typeof turnBudget>;
}

export interface AgentDriver {
  readonly history: "local" | "remote";
  contextByteLimit?: number;
  /** The definition pinned by a driver that uses a remotely imported prompt. */
  definitionHash?: string;
  /** Saves newly known references and event positions before proceeding. */
  runTurn(
    request: AgentTurnRequest,
    save: SaveAgentProgress,
  ): Promise<AgentTurnOutcome>;
  settle(progress: AgentProgress): Promise<AgentSettlement>;
  stop(progress: AgentTurnProgress): Promise<void>;
  deleteChat(chat: AgentChatReference, signal?: AbortSignal): Promise<void>;
  test(signal?: AbortSignal): Promise<void>;
}

/** Work done preparing the first model request counts against the deadline. */
export function turnBudget(clock: Clock, caller: AbortSignal) {
  return {
    clock,
    caller,
    deadline: clock.now().getTime() + agentLimits.turnMs,
    signal: AbortSignal.any([caller, AbortSignal.timeout(agentLimits.turnMs)]),
  };
}

export function parseAgentArguments(
  schema: z.ZodType,
  raw: string,
  unsafe: (text: string) => boolean,
): { kind: "valid"; input: unknown } | { kind: "invalid" | "unsafe" } {
  if (unsafe(raw)) return { kind: "unsafe" };
  let found = false;
  let args: unknown;
  try {
    args = JSON.parse(raw, (key, value: unknown) => {
      if (unsafe(key) || (typeof value === "string" && unsafe(value)))
        found = true;
      return value;
    });
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: "invalid" };
    throw error;
  }
  if (found) return { kind: "unsafe" };
  const parsed = schema.safeParse(args);
  return parsed.success
    ? { kind: "valid", input: parsed.data }
    : { kind: "invalid" };
}
