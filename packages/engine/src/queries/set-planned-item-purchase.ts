import type { Database } from "better-sqlite3";

export type SetPlannedItemPurchaseData = {
  purchase: string | null;
  updated_at: string;
};

export type SetPlannedItemPurchaseParams = {
  user_id: number;
  id: number;
};

export type SetPlannedItemPurchaseResult = {
  changes: number;
};

export function setPlannedItemPurchase(
  db: Database,
  data: SetPlannedItemPurchaseData,
  params: SetPlannedItemPurchaseParams,
): SetPlannedItemPurchaseResult {
  const sql = `
	UPDATE planned_items SET purchase = ?, revision = revision + 1, updated_at = ?
	WHERE user_id = ? AND id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.purchase,
      data.updated_at,
      params.user_id,
      params.id,
    ]) as SetPlannedItemPurchaseResult;
}
