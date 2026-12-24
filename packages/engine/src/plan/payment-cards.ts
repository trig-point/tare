import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { deleteCards } from "../queries/plan-cards/delete-cards.ts";
import { insertCard } from "../queries/plan-cards/insert-card.ts";
import { upsertCardReport } from "../queries/plan-cards/upsert-card-report.ts";

const paymentCard = zod.strictObject({
  card_id: zod.string().min(1).max(128),
  // Any digit is refused, so a card number can never be stored as a brand.
  brand: zod
    .string()
    .trim()
    .min(1)
    .max(20)
    .regex(/^\P{N}*$/u),
  last_four: zod.string().regex(/^[0-9]{4}$/),
});
export const paymentCards = zod
  .array(paymentCard)
  .max(30)
  .refine(
    (cards) => new Set(cards.map((card) => card.card_id)).size === cards.length,
  );
// 30 cards stay under this even with every character escaped.
export const paymentCardsBodyLimit = 32_768;

/** Replaces the person's whole list. Call it inside a write transaction. */
export function storePaymentCards(
  database: Database,
  userId: number,
  cards: zod.output<typeof paymentCards>,
  reportedAt: string,
) {
  upsertCardReport(database, { user_id: userId, reported_at: reportedAt });
  deleteCards(database, { user_id: userId });
  for (const card of cards) insertCard(database, { user_id: userId, ...card });
}
