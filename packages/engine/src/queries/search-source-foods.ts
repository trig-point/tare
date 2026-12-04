import type { Database } from "better-sqlite3";

export type SearchSourceFoodsParams = {
  words: any;
};

export type SearchSourceFoodsResult = {
  id: number;
  source: "usda" | "off";
  name: string;
  brand: string | null;
  serving_size: number | null;
  serving_unit: string | null;
};

export function searchSourceFoods(
  db: Database,
  params: SearchSourceFoodsParams,
): SearchSourceFoodsResult[] {
  const sql = `
	SELECT id, source, name, brand, serving_size, serving_unit FROM source_foods
	WHERE NOT EXISTS (
	  SELECT 1 FROM json_each(CAST(? AS TEXT)) AS word
	  WHERE source_foods.name NOT LIKE '%' || word.value || '%' ESCAPE '!'
	)
	ORDER BY name, id
	LIMIT 20;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.words]);

  return rows.map((data) => mapArrayToSearchSourceFoodsResult(data));
}

function mapArrayToSearchSourceFoodsResult(data: any) {
  const result: SearchSourceFoodsResult = {
    id: data[0],
    source: data[1],
    name: data[2],
    brand: data[3],
    serving_size: data[4],
    serving_unit: data[5],
  };
  return result;
}
