import type { Database } from "better-sqlite3";

export type MappingInsertParams = {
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

export type MappingInsertResult = {
  changes: number;
  lastInsertRowid: number;
};

export function mappingInsert(
  db: Database,
  params: MappingInsertParams,
): MappingInsertResult {
  const sql = `
	INSERT INTO grocery_mappings (
	  request_id, user_id, generation, restore_nonce, mapping_key, food_id,
	  product_id, stock_unit_id, quantity_per_serving, details
	) VALUES (
	  ?, ?, ?, ?, ?, ?,
	  ?, ?, ?, ?
	);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.request_id,
      params.user_id,
      params.generation,
      params.restore_nonce,
      params.mapping_key,
      params.food_id,
      params.product_id,
      params.stock_unit_id,
      params.quantity_per_serving,
      params.details,
    ]) as MappingInsertResult;
}
