import { OperationError } from "../operations/registry.ts";

const maxCents = 1_000_000;
const clockPattern = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function cents(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > maxCents)
    throw new OperationError(400, "invalid_amount");
  return value;
}

export function formatClock(minute: number): string {
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

export function parseWindow(window: { start: string; end: string }) {
  const start = clockPattern.exec(window.start);
  const end = clockPattern.exec(window.end);
  if (!start || !end) throw new OperationError(400, "invalid_window");
  const startMinute = Number(start[1]) * 60 + Number(start[2]);
  const endMinute = Number(end[1]) * 60 + Number(end[2]);
  if (startMinute >= endMinute) throw new OperationError(400, "invalid_window");
  return { start_minute: startMinute, end_minute: endMinute };
}
