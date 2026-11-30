import type { Database } from "better-sqlite3";

export type MappingLatestParams = {
  user_id: number;
  mapping_key: string;
};

export type MappingLatestResult = {
  id: number;
  request_id: number;
  user_id: number;
  generation: number;
  restore_nonce: string;
  mapping_key: string;
  food_id: number;
  product_id: number;
  stock_unit_id: number;
  quantity_per_serving: number;
  details: string;
};

export function mappingLatest(
  db: Database,
  params: MappingLatestParams,
): MappingLatestResult | null {
  const sql = `
	SELECT * FROM grocery_mappings WHERE user_id = ? AND mapping_key = ? ORDER BY id DESC LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.mapping_key]);

  return res ? mapArrayToMappingLatestResult(res) : null;
}

function mapArrayToMappingLatestResult(data: any) {
  const result: MappingLatestResult = {
    id: data[0],
    request_id: data[1],
    user_id: data[2],
    generation: data[3],
    restore_nonce: data[4],
    mapping_key: data[5],
    food_id: data[6],
    product_id: data[7],
    stock_unit_id: data[8],
    quantity_per_serving: data[9],
    details: data[10],
  };
  return result;
}
