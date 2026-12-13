import type { Database } from "better-sqlite3";
import { selectPrepBatchByFood } from "../queries/prep/select-prep-batch-by-food.ts";

/** A per-container food stands for one portion of a planned batch, so nothing stocks or binds it. */
export function isContainerFood(
  database: Database,
  userId: number,
  foodId: number,
): boolean {
  return (
    selectPrepBatchByFood(database, { user_id: userId, food_id: foodId }) !==
    null
  );
}
