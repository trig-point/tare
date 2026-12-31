import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { OperationError } from "../operations/registry.ts";
import { defaultContextBytes } from "./context.ts";
import {
  agentLimits,
  agentRequestBytes,
  definitionMismatchIssue,
  harborwallDefinitionFile,
} from "./contract.ts";
import { chatInstructions } from "./prompt.ts";
import { chatToolSchemas, toolDefinitions } from "./registry.ts";

export const definitionFile = new URL(
  harborwallDefinitionFile,
  import.meta.url,
);

export function buildDefinition() {
  const definition = {
    appId: "tare",
    name: "Tare",
    definitionVersion: 1,
    kind: "claude",
    model: "claude-sonnet-5-6",
    effort: "medium",
    systemPrompt: chatInstructions,
    tools: toolDefinitions(chatToolSchemas).map(
      ({ name, description, parameters }) => ({
        name,
        description,
        inputSchema: parameters,
      }),
    ),
    corpusGrants: [],
    limits: {
      maxToolCalls: agentLimits.toolCalls,
      turnTimeoutMs: agentLimits.turnMs,
      questionTimeoutMs: 60_000,
      idleStopMs: 300_000,
      maxConcurrentTurns: 1,
      maxBodyBytes: agentRequestBytes,
      maxContextNoteBytes: defaultContextBytes,
    },
  };
  const sourceHash = createHash("sha256")
    .update(JSON.stringify(definition))
    .digest("hex");
  return { ...definition, sourceHash };
}

export const renderDefinition = () =>
  `${JSON.stringify(buildDefinition(), null, 2)}\n`;

export class AgentDefinitionMismatch extends OperationError {
  declare submitUncertain?: true;

  constructor() {
    super(503, "agent_definition_mismatch", {}, [definitionMismatchIssue]);
  }
}

export function assertChatDefinition(pinnedHash?: string) {
  const expected = buildDefinition();
  if (pinnedHash !== undefined && pinnedHash !== expected.sourceHash)
    throw new AgentDefinitionMismatch();
  let bundled: unknown;
  try {
    bundled = JSON.parse(readFileSync(definitionFile, "utf8"));
  } catch {
    throw new AgentDefinitionMismatch();
  }
  if (!isDeepStrictEqual(bundled, expected))
    throw new AgentDefinitionMismatch();
  return expected.sourceHash;
}
