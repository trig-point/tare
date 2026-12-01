import type { Database } from "better-sqlite3";

export type ReadStagedSetupParams = {
  line_id: number;
};

export type ReadStagedSetupResult = {
  id: number;
  line_id: number;
  input: string;
  input_hash: string;
  order_revision_seen: number;
  generation: number;
  restore_nonce: string;
  created_at: string;
};

export function readStagedSetup(
  db: Database,
  params: ReadStagedSetupParams,
): ReadStagedSetupResult | null {
  const sql = `
	SELECT * FROM grocery_staged_setups WHERE line_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.line_id]);

  return res ? mapArrayToReadStagedSetupResult(res) : null;
}

function mapArrayToReadStagedSetupResult(data: any) {
  const result: ReadStagedSetupResult = {
    id: data[0],
    line_id: data[1],
    input: data[2],
    input_hash: data[3],
    order_revision_seen: data[4],
    generation: data[5],
    restore_nonce: data[6],
    created_at: data[7],
  };
  return result;
}
