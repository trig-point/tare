import type { Database } from "better-sqlite3";

export type SetRemoteAddressData = {
  address: string | null;
};

export type SetRemoteAddressParams = {
  id: number;
};

export type SetRemoteAddressResult = {
  changes: number;
};

export function setRemoteAddress(
  db: Database,
  data: SetRemoteAddressData,
  params: SetRemoteAddressParams,
): SetRemoteAddressResult {
  const sql = `
	UPDATE agent_chats SET remote_address = ? WHERE id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([data.address, params.id]) as SetRemoteAddressResult;
}
