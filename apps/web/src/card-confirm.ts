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
  kcal_range?: { low: number; high: number } | null | undefined;
  totals: {
    kcal: { total: number | null; known_subtotal: number; complete: boolean };
  };
  remaining: { kcal: number | null };
};

export function pendingCardFoods(
  today: Pick<Today, "day" | "entries"> | undefined,
  records: QueueEntry[],
  person: number,
) {
  const saved = new Set(today?.entries.map((entry) => entry.client_id));
  const meals = new Set(today?.entries.map((entry) => entry.meal_client_id));
  const seen = new Set<string>();
  const pending: { id: string; name: string; kcal: number | null }[] = [];
  for (const entry of records) {
    if (
      entry.person_id !== person ||
      entry.kind !== "card_confirm" ||
      entry.state !== "pending"
    )
      continue;
    const parsed = cardConfirm.safeParse(entry.body);
    if (!parsed.success || (today && parsed.data.day !== today.day)) continue;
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
      pending.push(row);
    }
  }
  return pending;
}

export function todayWithCardConfirms<Data extends Today>(
  today: Data,
  records: QueueEntry[],
  person: number,
): Data {
  const pending = pendingCardFoods(today, records, person);
  if (!pending.length) return today;
  const unknown = pending.some((row) => row.kcal === null);
  const kcal = pending.reduce((sum, row) => sum + (row.kcal ?? 0), 0);
  const total = today.totals.kcal;
  const complete = total.complete && !unknown;
  return {
    ...today,
    kcal_range:
      today.kcal_range && !unknown
        ? {
            low: today.kcal_range.low + kcal,
            high: today.kcal_range.high + kcal,
          }
        : null,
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
