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
  changes: number;
};

export function skipPlannedItemsOffTemplate(
  db: Database,
  data: SkipPlannedItemsOffTemplateData,
  params: SkipPlannedItemsOffTemplateParams,
): SkipPlannedItemsOffTemplateResult {
  const sql = `
	UPDATE planned_items SET state = 'skipped', revision = revision + 1, updated_at = ?
	WHERE user_id = ? AND day = ? AND state = 'planned'
	AND template_id IS NOT NULL AND template_id != ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.updated_at,
      params.user_id,
      params.day,
      params.template_id,
    ]) as SkipPlannedItemsOffTemplateResult;
}
