import type { Database } from "better-sqlite3";

export type SelectEntryReceiptParams = {
  user_id: number;
  intake_entry_id: number;
  mutation_id: string;
};

export type SelectEntryReceiptResult = {
  mutation_id: string;
};

export function selectEntryReceipt(
  db: Database,
  params: SelectEntryReceiptParams,
): SelectEntryReceiptResult | null {
  const sql = `
	SELECT mutation_id FROM meal_actions
	WHERE user_id = ? AND intake_entry_id = ? AND mutation_id = ?
	LIMIT 1
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.intake_entry_id, params.mutation_id]);

  return res ? mapArrayToSelectEntryReceiptResult(res) : null;
}

function mapArrayToSelectEntryReceiptResult(data: any) {
  const result: SelectEntryReceiptResult = {
    mutation_id: data[0],
  };
  return result;
}
