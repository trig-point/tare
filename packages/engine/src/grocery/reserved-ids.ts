import { randomUUID } from "node:crypto";
import { z } from "zod";
import { OperationError } from "../operations/registry.ts";

export const runnerIdPattern =
  /^r[0-9a-f]{7}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const runnerId = z.string().regex(runnerIdPattern);
export const isRunnerId = (value: string) =>
  runnerIdPattern.test(value.toLowerCase());
export const newRunnerId = () => `r${randomUUID().slice(1)}`;

export function refuseReserved(mutationId: string) {
  // The format keeps the gate closed even if a reservation row is missing or deleted.
  if (isRunnerId(mutationId)) throw new OperationError(409, "grocery_reserved");
}
