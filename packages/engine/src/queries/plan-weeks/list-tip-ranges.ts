import type { Database } from "better-sqlite3";

export type ListTipRangesParams = {
  user_id: number;
};

export type ListTipRangesResult = {
  up_to_miles: number | null;
  tip_cents: number;
};

export function listTipRanges(
  db: Database,
  params: ListTipRangesParams,
): ListTipRangesResult[] {
  const sql = `
	SELECT up_to_miles, tip_cents FROM plan_tip_ranges WHERE user_id = ? ORDER BY position
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListTipRangesResult(data));
}

function mapArrayToListTipRangesResult(data: any) {
  const result: ListTipRangesResult = {
    up_to_miles: data[0],
    tip_cents: data[1],
  };
  return result;
}
