import type { Database } from "better-sqlite3";

export type TakeBackPurchaseData = {
  taken_back_at: string | null;
  mutation_id: string | null;
};

export type TakeBackPurchaseParams = {
  user_id: number;
  id: number;
};

export type TakeBackPurchaseResult = {
  id: number;
  batch_id: number;
  source: string;
  created_at: string;
  taken_back_at: string | null;
};

export function takeBackPurchase(
  db: Database,
  data: TakeBackPurchaseData,
  params: TakeBackPurchaseParams,
): TakeBackPurchaseResult[] {
  const sql = `
	UPDATE prep_batch_purchases
	SET taken_back_at = ?, taken_back_mutation_id = ?
	WHERE user_id = ? AND id = ? AND taken_back_at IS NULL
	RETURNING id, batch_id, source, created_at, taken_back_at
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.taken_back_at, data.mutation_id, params.user_id, params.id]);

  return rows.map((data) => mapArrayToTakeBackPurchaseResult(data));
}

function mapArrayToTakeBackPurchaseResult(data: any) {
  const result: TakeBackPurchaseResult = {
    id: data[0],
    batch_id: data[1],
    source: data[2],
    created_at: data[3],
    taken_back_at: data[4],
  };
  return result;
}
