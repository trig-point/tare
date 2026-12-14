import type { Database } from "better-sqlite3";

export type SkipPlannedItemsOffTemplateData = {
  updated_at: string;
};

export type SkipPlannedItemsOffTemplateParams = {
  user_id: number;
  day: string;
  template_id: number;
};

export type SkipPlannedItemsOffTemplateResult = {
  id: number;
  state: string;
};

export function skipPlannedItemsOffTemplate(
  db: Database,
  data: SkipPlannedItemsOffTemplateData,
  params: SkipPlannedItemsOffTemplateParams,
): SkipPlannedItemsOffTemplateResult[] {
  const sql = `
	UPDATE planned_items SET state = 'skipped', revision = revision + 1, updated_at = ?
	WHERE user_id = ? AND day = ? AND state = 'planned'
	AND template_id IS NOT NULL AND template_id != ?
	RETURNING id, state;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.updated_at, params.user_id, params.day, params.template_id]);

  return rows.map((data) => mapArrayToSkipPlannedItemsOffTemplateResult(data));
}

function mapArrayToSkipPlannedItemsOffTemplateResult(data: any) {
  const result: SkipPlannedItemsOffTemplateResult = {
    id: data[0],
    state: data[1],
  };
  return result;
}
