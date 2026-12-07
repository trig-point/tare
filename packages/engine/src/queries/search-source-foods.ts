import type { Database } from "better-sqlite3";

export type SearchSourceFoodsParams = {
  words: any;
  phrase: string;
};

export type SearchSourceFoodsResult = {
  id: number;
  source: "usda" | "off";
  name: string;
  brand: string | null;
  serving_size: number | null;
  serving_unit: string | null;
  kcal: number | null;
  protein_g: number | null;
};

export function searchSourceFoods(
  db: Database,
  params: SearchSourceFoodsParams,
): SearchSourceFoodsResult[] {
  const sql = `
	SELECT id, source, name, brand, serving_size, serving_unit, kcal, protein_g FROM source_foods
	WHERE NOT EXISTS (
	  SELECT 1 FROM json_each(CAST(? AS TEXT)) AS word
	  WHERE source_foods.name NOT LIKE '%' || word.value || '%' ESCAPE '!'
	)
	ORDER BY
	  -- Exact and whole-phrase matches rank first, so the 20-row limit drops looser ones.
	  CASE
	    WHEN name LIKE ? ESCAPE '!' THEN 0
	    WHEN name LIKE '%' || ? || '%' ESCAPE '!' THEN 1
	    ELSE 2
	  END,
	  name, id
	LIMIT 20;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.words, params.phrase, params.phrase]);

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
    kcal: data[6],
    protein_g: data[7],
  };
  return result;
}
