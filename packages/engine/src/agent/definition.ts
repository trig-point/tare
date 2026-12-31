import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { OperationError } from "../operations/registry.ts";
import { agentLimits } from "./contract.ts";
import { chatInstructions } from "./prompt.ts";
import { chatToolSchemas, toolDefinitions } from "./registry.ts";

const fileName = "tare.harborwall.json";
export const definitionFile = new URL(fileName, import.meta.url);

export function buildDefinition() {
  const definition = {
    kind: "claude",
    systemPrompt: chatInstructions,
    tools: toolDefinitions(chatToolSchemas).map(
      ({ name, description, parameters }) => ({
        name,
        description,
        inputSchema: parameters,
      }),
    ),
    corpusGrants: [],
    limits: agentLimits,
  };
  const hash = createHash("sha256")
    .update(JSON.stringify(definition))
    .digest("hex");
  return { ...definition, hash };
}

export const renderDefinition = () =>
  `${JSON.stringify(buildDefinition(), null, 2)}\n`;

export function assertChatDefinition(pinnedHash?: string) {
  const expected = buildDefinition();
  const mismatch = new OperationError(503, "agent_definition_mismatch", {}, [
    `Import ${fileName} in Harborwall.`,
  ]);
  if (pinnedHash !== undefined && pinnedHash !== expected.hash) throw mismatch;
  let bundled: unknown;
  try {
    bundled = JSON.parse(readFileSync(definitionFile, "utf8"));
  } catch {
    throw mismatch;
  }
  if (!isDeepStrictEqual(bundled, expected)) throw mismatch;
  return expected.hash;
}
