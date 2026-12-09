import type { Database } from "better-sqlite3";

export type SelectReferenceBodyFatParams = {
  user_id: number;
};

export type SelectReferenceBodyFatResult = {
  body_fat_pct: number | null;
};

export function selectReferenceBodyFat(
  db: Database,
  params: SelectReferenceBodyFatParams,
): SelectReferenceBodyFatResult | null {
  const sql = `
	SELECT body_fat_pct FROM (
	  SELECT day, measured_at AS taken_at, body_fat_pct
	  FROM weights
	  WHERE user_id = ? AND body_fat_pct IS NOT NULL AND source IS NOT 'scale'
	  UNION ALL
	  SELECT day, created_at AS taken_at, body_fat_pct
	  FROM body_scans
	  WHERE user_id = ?
	)
	ORDER BY day DESC, taken_at DESC
	LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.user_id]);

  return res ? mapArrayToSelectReferenceBodyFatResult(res) : null;
}

function mapArrayToSelectReferenceBodyFatResult(data: any) {
  const result: SelectReferenceBodyFatResult = {
    body_fat_pct: data[0],
  };
  return result;
}
