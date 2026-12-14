import type { Database } from "better-sqlite3";

export type ListSweepContainersParams = {
  user_id: number;
};

export type ListSweepContainersResult = {
  id: number;
  state: string;
  spoil_by: string | null;
  planned_item_id: number | null;
  batch_slot: string;
  batch_food_id: number;
  prep_day: string;
  item_day: string | null;
  item_template_id: number | null;
  item_position: number | null;
  item_state: string | null;
  item_revision: number | null;
};

export function listSweepContainers(
  db: Database,
  params: ListSweepContainersParams,
): ListSweepContainersResult[] {
  const sql = `
	SELECT container.id, container.state, container.spoil_by, container.planned_item_id,
	  batch.slot AS batch_slot, batch.food_id AS batch_food_id, batch.prep_day,
	  item.day AS item_day, item.template_id AS item_template_id, item.position AS item_position,
	  item.state AS item_state, item.revision AS item_revision
	FROM prep_containers container
	JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
	LEFT JOIN planned_items item ON item.user_id = container.user_id AND item.id = container.planned_item_id
	WHERE container.user_id = ? AND container.state IN ('planned_prep', 'fridge')
	ORDER BY container.id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListSweepContainersResult(data));
}

function mapArrayToListSweepContainersResult(data: any) {
  const result: ListSweepContainersResult = {
    id: data[0],
    state: data[1],
    spoil_by: data[2],
    planned_item_id: data[3],
    batch_slot: data[4],
    batch_food_id: data[5],
    prep_day: data[6],
    item_day: data[7],
    item_template_id: data[8],
    item_position: data[9],
    item_state: data[10],
    item_revision: data[11],
  };
  return result;
}
