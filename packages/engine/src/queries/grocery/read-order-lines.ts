import type { Database } from "better-sqlite3";

export type ReadOrderLinesParams = {
  order_id: number;
};

export type ReadOrderLinesResult = {
  id: number;
  source_line_id: string;
  name: string;
  issuer_product_id: string;
  barcode: string | null;
  pack_text: string;
  delivered_micros: number;
  purchased_date: string | null;
  state: string;
  revision: number;
  scanned_barcode: string | null;
  scanned_format: string | null;
  scanned_revision: number | null;
};

export function readOrderLines(
  db: Database,
  params: ReadOrderLinesParams,
): ReadOrderLinesResult[] {
  const sql = `
	SELECT id, source_line_id, name, issuer_product_id, barcode, pack_text, delivered_micros,
	       purchased_date, state, revision, scanned_barcode, scanned_format, scanned_revision
	FROM grocery_order_lines WHERE order_id = ? ORDER BY id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.order_id]);

  return rows.map((data) => mapArrayToReadOrderLinesResult(data));
}

function mapArrayToReadOrderLinesResult(data: any) {
  const result: ReadOrderLinesResult = {
    id: data[0],
    source_line_id: data[1],
    name: data[2],
    issuer_product_id: data[3],
    barcode: data[4],
    pack_text: data[5],
    delivered_micros: data[6],
    purchased_date: data[7],
    state: data[8],
    revision: data[9],
    scanned_barcode: data[10],
    scanned_format: data[11],
    scanned_revision: data[12],
  };
  return result;
}
