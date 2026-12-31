import type { AgentMessage } from "./driver.ts";

export const defaultContextBytes = 32 * 1024;

export function packChatContext(
  summary: string,
  history: readonly AgentMessage[],
  byteLimit: number,
) {
  const heading = "\nRecent messages (oldest first):";
  let remaining = byteLimit - Buffer.byteLength(summary);
  if (remaining < 0) return null;
  remaining -= Buffer.byteLength(heading);
  const newest = [];
  for (const message of history.slice().reverse()) {
    const line = `\n${JSON.stringify(message)}`;
    remaining -= Buffer.byteLength(line);
    if (remaining < 0) break;
    newest.push(line);
  }
  return newest.length
    ? summary + heading + newest.reverse().join("")
    : summary;
}
