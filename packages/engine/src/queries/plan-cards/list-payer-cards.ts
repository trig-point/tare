import type { Database } from "better-sqlite3";

export type ListPayerCardsParams = {
  user_id: number;
};

export type ListPayerCardsResult = {
  payer_key: string;
  card_id: string;
  asked: number;
  listed: number;
};

export function listPayerCards(
  db: Database,
  params: ListPayerCardsParams,
): ListPayerCardsResult[] {
  const sql = `
	SELECT payer_key, card_id, asked,
	  EXISTS (
	    SELECT 1 FROM plan_cards
	    WHERE plan_cards.user_id = plan_payer_cards.user_id AND plan_cards.card_id = plan_payer_cards.card_id
	  ) AS listed
	FROM plan_payer_cards WHERE user_id = ? ORDER BY payer_key
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListPayerCardsResult(data));
}

function mapArrayToListPayerCardsResult(data: any) {
  const result: ListPayerCardsResult = {
    payer_key: data[0],
    card_id: data[1],
    asked: data[2],
    listed: data[3],
  };
  return result;
}
