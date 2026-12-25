import type { Database } from "better-sqlite3";

export type ListCardsParams = {
  user_id: number;
};

export type ListCardsResult = {
  card_id: string;
  brand: string;
  last_four: string;
};

export function listCards(
  db: Database,
  params: ListCardsParams,
): ListCardsResult[] {
  const sql = `
	SELECT card_id, brand, last_four FROM plan_cards
	WHERE user_id = ? ORDER BY brand, last_four, card_id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListCardsResult(data));
}

function mapArrayToListCardsResult(data: any) {
  const result: ListCardsResult = {
    card_id: data[0],
    brand: data[1],
    last_four: data[2],
  };
  return result;
}
