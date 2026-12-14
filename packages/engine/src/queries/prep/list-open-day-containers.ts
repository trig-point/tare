import type { Database } from "better-sqlite3";

export type ListOpenDayContainersParams = {
  user_id: number;
  day: string;
};

export type ListOpenDayContainersResult = {
  id: number;
  state: string;
  batch_food_id: number;
  item_id: number;
  template_id: number | null;
  position: number | null;
  item_revision: number;
};

export function listOpenDayContainers(
  db: Database,
  params: ListOpenDayContainersParams,
): ListOpenDayContainersResult[] {
  const sql = `
	SELECT container.id, container.state, batch.food_id AS batch_food_id,
	  item.id AS item_id, item.template_id, item.position, item.revision AS item_revision
	FROM prep_containers container
	JOIN prep_batches batch ON batch.user_id = container.user_id AND batch.id = container.batch_id
	JOIN planned_items item ON item.user_id = container.user_id AND item.id = container.planned_item_id
	WHERE container.user_id = ? AND container.state IN ('planned_prep', 'fridge')
	  AND item.day = ? AND item.state = 'planned'
	  AND item.template_id IS NOT NULL AND item.position IS NOT NULL
	ORDER BY container.id
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.day]);

  return rows.map((data) => mapArrayToListOpenDayContainersResult(data));
}

function mapArrayToListOpenDayContainersResult(data: any) {
  const result: ListOpenDayContainersResult = {
    id: data[0],
    state: data[1],
    batch_food_id: data[2],
    item_id: data[3],
    template_id: data[4],
    position: data[5],
    item_revision: data[6],
  };
  return result;
}
