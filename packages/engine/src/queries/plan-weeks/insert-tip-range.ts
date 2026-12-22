import type { Database } from "better-sqlite3";

export type InsertTipRangeParams = {
  user_id: number | null;
  position: number | null;
  up_to_miles: number | null;
  tip_cents: number;
};

export type InsertTipRangeResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertTipRange(
  db: Database,
  params: InsertTipRangeParams,
): InsertTipRangeResult {
  const sql = `
	INSERT INTO plan_tip_ranges (user_id, position, up_to_miles, tip_cents)
	VALUES (?, ?, ?, ?)
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.position,
      params.up_to_miles,
      params.tip_cents,
    ]) as InsertTipRangeResult;
}
