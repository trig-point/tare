import type { Database } from "better-sqlite3";

export type ListDeletionOwnersResult = {
  user_id: number;
};

export function listDeletionOwners(db: Database): ListDeletionOwnersResult[] {
  const sql = `
	SELECT DISTINCT user_id FROM agent_chat_deletions;
	
	`;
  const rows = db.prepare(sql).raw(true).all();

  return rows.map((data) => mapArrayToListDeletionOwnersResult(data));
}

function mapArrayToListDeletionOwnersResult(data: any) {
  const result: ListDeletionOwnersResult = {
    user_id: data[0],
  };
  return result;
}
