import type { Database } from "better-sqlite3";

export type ClearStagedSetupsResult = {
  changes: number;
};

export function clearStagedSetups(db: Database): ClearStagedSetupsResult {
  const sql = `
	DELETE FROM grocery_staged_setups;
	
	`;
  return db.prepare(sql).run() as ClearStagedSetupsResult;
}
