import type { Database } from "better-sqlite3";

export type SelectSlotLatestItemParams = {
  user_id: number;
  day: string;
  template_id: number;
  position: number;
};

export type SelectSlotLatestItemResult = {
  id: number;
  state: string;
  order_meal_id: number | null;
  person_skipped: number;
};

export function selectSlotLatestItem(
  db: Database,
  params: SelectSlotLatestItemParams,
): SelectSlotLatestItemResult | null {
  const sql = `
	SELECT item.id, item.state, item.order_meal_id,
	  EXISTS (
	    SELECT 1 FROM meal_actions action
	    WHERE action.user_id = item.user_id AND action.planned_item_id = item.id AND action.action = 'skip'
	  ) AS person_skipped
	FROM planned_items item
	WHERE item.user_id = ? AND item.day = ? AND item.template_id = ? AND item.position = ?
	ORDER BY item.id DESC LIMIT 1
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.day, params.template_id, params.position]);

  return res ? mapArrayToSelectSlotLatestItemResult(res) : null;
}

function mapArrayToSelectSlotLatestItemResult(data: any) {
  const result: SelectSlotLatestItemResult = {
    id: data[0],
    state: data[1],
    order_meal_id: data[2],
    person_skipped: data[3],
  };
  return result;
}
