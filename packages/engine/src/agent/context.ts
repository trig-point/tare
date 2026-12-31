import type { AgentMessage } from "./driver.ts";

export const defaultContextBytes = 32 * 1024;

// At the row and line caps, six JSON bytes per code unit still fit in 32 KiB.
const compactTextLength = 48;

export function chatSummary(
  card: readonly object[],
  lines: readonly object[],
  compact = false,
) {
  const encode = (value: readonly object[]) =>
    JSON.stringify(value, (_key, field: unknown) =>
      compact && typeof field === "string"
        ? field.slice(0, compactTextLength)
        : field,
    );
  return `Current rows: ${encode(card)}\nLines: ${encode(lines)}`;
}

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
