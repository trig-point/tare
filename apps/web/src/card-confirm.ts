import { cardConfirm, type QueueEntry } from "./outbox-store.ts";

export function cardPendingRows(
  records: QueueEntry[],
  person: number,
  chat: number,
) {
  const rows = new Set<string>();
  for (const entry of records) {
    if (
      entry.person_id !== person ||
      entry.kind !== "card_confirm" ||
      entry.state !== "pending"
    )
      continue;
    const parsed = cardConfirm.safeParse(entry.body);
    if (parsed.success && parsed.data.chat_id === chat)
      for (const row of parsed.data.rows) rows.add(row.id);
  }
  return rows;
}

type Today = {
  day: string;
  entries: { client_id: string; meal_client_id?: string | undefined }[];
  totals: {
    kcal: { total: number | null; known_subtotal: number; complete: boolean };
  };
  remaining: { kcal: number | null };
};

export function todayWithCardConfirms<Data extends Today>(
  today: Data,
  records: QueueEntry[],
  person: number,
): Data {
  const saved = new Set(today.entries.map((entry) => entry.client_id));
  const meals = new Set(today.entries.map((entry) => entry.meal_client_id));
  const seen = new Set<string>();
  let kcal = 0;
  let unknown = false;
  for (const entry of records) {
    if (
      entry.person_id !== person ||
      entry.kind !== "card_confirm" ||
      entry.state !== "pending"
    )
      continue;
    const parsed = cardConfirm.safeParse(entry.body);
    if (!parsed.success || parsed.data.day !== today.day) continue;
    for (const row of parsed.data.rows) {
      if (
        seen.has(row.id) ||
        saved.has(row.id) ||
        (row.dish &&
          parsed.data.dish_key !== null &&
          meals.has(parsed.data.dish_key))
      )
        continue;
      seen.add(row.id);
      if (row.kcal === null) unknown = true;
      else kcal += row.kcal;
    }
  }
  if (!seen.size) return today;
  const total = today.totals.kcal;
  const complete = total.complete && !unknown;
  return {
    ...today,
    totals: {
      ...today.totals,
      kcal: {
        complete,
        known_subtotal: total.known_subtotal + kcal,
        total: complete && total.total !== null ? total.total + kcal : null,
      },
    },
    remaining: {
      ...today.remaining,
      kcal:
        unknown || today.remaining.kcal === null
          ? null
          : today.remaining.kcal - kcal,
    },
  };
}
