import type { FoodTurnRow } from "../../../packages/engine/src/agent/food-contract.ts";
import { foldName } from "../../../packages/nutrition/src/identity.ts";
import type { ChatLine } from "./agent-chat-api.ts";
import { type CardDish, cardDish, dishPart } from "./food-chat-dish.ts";

export type CardRow = {
  /** Also the client id the row is queued under. */
  id: string;
  words: string;
  reference: FoodTurnRow["reference"];
  servings: string;
  food: FoodTurnRow["food"];
  onHand: FoodTurnRow["on_hand"];
  /** A shared restaurant dish, logged by its place and share instead of a food. */
  dish?: CardDish | undefined;
  eatingOut?: boolean | undefined;
};

export type FoodChatState = {
  entries: ChatLine[];
  draft: string;
  rows: CardRow[];
  turn: boolean;
  confirming: boolean;
};

export function cardRow(row: FoodTurnRow, id: string): CardRow {
  return {
    id,
    words: row.words,
    reference: row.reference,
    servings: row.servings === null ? "" : String(row.servings),
    food: row.food,
    onHand: row.on_hand,
    ...(row.dish && { dish: cardDish(row.dish) }),
  };
}

/** The row's servings, or null while the field is not a positive number. */
export function rowServings(row: CardRow) {
  const value = Number(row.servings);
  return row.servings.trim() && Number.isFinite(value) && value > 0
    ? value
    : null;
}

const toLog = (rows: CardRow[]) =>
  rows.filter((row) => !row.onHand && !row.dish);
const dishRows = (rows: CardRow[]) => rows.filter((row) => row.dish);

/** Whether the row's Log button can write now. */
export function canLogMeal(row: CardRow, { turn, confirming }: FoodChatState) {
  const servings = rowServings(row);
  return (
    !turn &&
    !confirming &&
    row.onHand?.nutrition === "known" &&
    servings !== null &&
    servings <= 1
  );
}

export function sameDishTwice(rows: CardRow[]) {
  const names = dishRows(rows).flatMap((row) => {
    const name = foldName(row.dish?.dish ?? "");
    return name ? [`${foldName(row.dish?.place ?? "")}\n${name}`] : [];
  });
  return new Set(names).size < names.length;
}

export function canConfirm(
  { rows, turn, confirming }: FoodChatState,
  allowUnread = false,
) {
  const waiting = toLog(rows);
  const dishes = dishRows(rows);
  return (
    !turn &&
    !confirming &&
    waiting.length + dishes.length > 0 &&
    !sameDishTwice(rows) &&
    dishes.every(
      (row) =>
        row.dish &&
        (dishPart(row.dish) ||
          (allowUnread &&
            !row.dish.read &&
            row.dish.place.trim() &&
            row.dish.dish.trim() &&
            row.dish.ate &&
            row.dish.of)),
    ) &&
    waiting.every((row) => row.food !== null && rowServings(row) !== null)
  );
}
