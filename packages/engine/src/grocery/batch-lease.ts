import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { acquireBatchLease } from "../queries/grocery/acquire-batch-lease.ts";
import { clearExpiredBatchLease } from "../queries/grocery/clear-expired-batch-lease.ts";
import { readActiveBatch } from "../queries/grocery/read-active-batch.ts";
import { readBatchLease } from "../queries/grocery/read-batch-lease.ts";
import { readBatchReservation } from "../queries/grocery/read-batch-reservation.ts";
import { readNonce } from "../queries/grocery/read-nonce.ts";
import { releaseBatchLease } from "../queries/grocery/release-batch-lease.ts";
import { renewBatchLease } from "../queries/grocery/renew-batch-lease.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";

export const leaseMilliseconds = 120_000;
export type BatchFence = Readonly<{
  user_id: number;
  batch_id: number;
  token: string;
}>;

export function acquireGroceryBatchLease(
  database: Database,
  userId: number,
  batchId: number,
  now: number,
): BatchFence | null {
  const fence = { user_id: userId, batch_id: batchId, token: randomUUID() };
  return writeTransaction(database, (scope) => {
    const database = scopeDatabase(scope);
    if (!readActiveBatch(database, fence).length) return null;
    clearExpiredBatchLease(database, { user_id: userId, now });
    return acquireBatchLease(database, {
      ...fence,
      expires_at: now + leaseMilliseconds,
    })
      ? fence
      : null;
  });
}

export function renewGroceryBatchLease(
  database: Database,
  fence: BatchFence,
  now: number,
) {
  return (
    renewBatchLease(
      database,
      {
        expires_at: now + leaseMilliseconds,
      },
      { ...fence, now },
    ).length === 1
  );
}

export function releaseGroceryBatchLease(
  database: Database,
  fence: BatchFence,
) {
  return releaseBatchLease(database, fence).length === 1;
}

export function assertGroceryRequestAccess(
  database: Database,
  userId: number,
  mutationId: string,
  fence: BatchFence | undefined,
  now: number,
  mode: "execute" | "reconcile" | "abandon" = "execute",
) {
  const [reservation] = readBatchReservation(database, {
    user_id: userId,
    mutation_id: mutationId.toLowerCase(),
  });
  if (!reservation && !fence) return null;
  // Retired IDs stay reserved after a line gets a new request.
  if (
    !reservation ||
    !fence ||
    fence.user_id !== userId ||
    reservation.batch_id !== fence.batch_id ||
    reservation.retired ||
    reservation.batch_state !== "active" ||
    (mode === "execute"
      ? reservation.line_state !== "executing" || reservation.restore_hold
      : !["executing", "finished"].includes(reservation.line_state)) ||
    !readBatchLease(database, { ...fence, now }).length
  )
    throw new OperationError(409, "grocery_batch_reserved");
  if (mode === "abandon") return reservation;
  const connection = readConnection(database);
  if (
    !connection ||
    connection.reset_required ||
    connection.user_id !== userId ||
    reservation.generation !== connection.generation ||
    (reservation.restore_nonce !== readNonce(database)?.nonce &&
      !(mode === "reconcile" && reservation.restore_hold))
  )
    throw new OperationError(409, "grocery_connection_changed");
  return reservation;
}
