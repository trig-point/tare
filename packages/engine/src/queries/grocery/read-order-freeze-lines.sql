SELECT frozen.freeze_id, frozen.plan_number, line.source_line_id
FROM grocery_freeze_lines AS frozen
JOIN grocery_order_lines AS line ON line.id = frozen.line_id
WHERE frozen.freeze_id IN (SELECT value FROM json_each(CAST(:freeze_ids AS TEXT)))
ORDER BY frozen.freeze_id, frozen.plan_number, line.source_line_id;
