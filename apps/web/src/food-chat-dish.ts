import { z } from "zod";
import {
  cleanDish,
  type ReadDish,
  type RowDish,
} from "../../../packages/engine/src/agent/food-contract.ts";
import { request } from "./api.ts";
import { rangeText } from "./range-text.ts";
import { displayNumber } from "./today-api.ts";

export type DishLookup = Pick<ReadDish, "published" | "saved" | "overwrite">;
export const noMatch: DishLookup = {
  published: null,
  saved: null,
  overwrite: null,
};

export type CardDish = {
  place: string;
  dish: string;
  /** The card's own range, typed or guessed; unused while `typed` is false. */
  low: string;
  high: string;
  ate: string;
  of: string;
  typed: boolean;
  /** The range is the model's, until the person edits it. */
  guess?: boolean | undefined;
  /** Null until the server has read this dish at this place. */
  read: DishLookup | null;
};

const text = (value: number | null) => (value === null ? "" : String(value));
const number = (value: string) => (value.trim() ? Number(value) : null);

export function cardDish(dish: ReadDish): CardDish {
  const typed =
    dish.origin !== "saved" && (dish.low !== null || dish.high !== null);
  return {
    place: dish.place ?? "",
    dish: dish.dish ?? "",
    low: typed ? text(dish.low) : "",
    high: typed ? text(dish.high) : "",
    ate: text(dish.ate),
    of: text(dish.of),
    typed,
    guess: dish.origin === "guess",
    read: {
      published: dish.published,
      saved: dish.saved,
      overwrite: dish.overwrite,
    },
  };
}

/** A saved estimate no sent range can replace, so it is the only range. */
export const savedOnly = ({ read }: CardDish) =>
  Boolean(read?.saved && !read.overwrite);

/** Whether the card's own range counts: any saved range or published dish beats a guess. */
export const ownRange = (row: CardDish) =>
  row.typed &&
  !(row.guess ? row.read?.saved || row.read?.published : savedOnly(row));

/** The range fields as shown: what was typed, else the saved estimate. */
export const shownRange = (row: CardDish) => {
  const { low, high, read } = row;
  return ownRange(row)
    ? { low, high }
    : {
        low: text(read?.saved?.low ?? null),
        high: text(read?.saved?.high ?? null),
      };
};

/** The shown range widened to whole numbers, which is all a typed one may hold. */
export function wholeRange(row: CardDish) {
  const { low, high } = shownRange(row);
  const whole = (value: string, round: (value: number) => number) =>
    value.trim() ? String(round(Number(value))) : value;
  return { low: whole(low, Math.floor), high: whole(high, Math.ceil) };
}

/** What goes back to the server: a range only when the person typed one. */
export const sentDish = (row: CardDish): RowDish =>
  cleanDish({
    place: row.place,
    dish: row.dish,
    low: ownRange(row) ? number(row.low) : null,
    high: ownRange(row) ? number(row.high) : null,
    guess: row.guess === true,
    ate: number(row.ate),
    of: number(row.of),
  });

/** A published dish with calories keeps them, so no range is asked for. */
export const fixedKcal = ({ read }: CardDish) => read?.published?.kcal ?? null;

/** This dish as the write takes it, or null while anything is missing. */
export function dishPart(row: CardDish) {
  const { place, dish, low, high, ate, of, guess } = sentDish(row);
  const { read } = row;
  if (!read || !place || !dish || ate === null || of === null) return null;
  const part = { dish, ate, of };
  if (fixedKcal(row) !== null || (!ownRange(row) && read.saved)) return part;
  if (low === null || high === null) return null;
  // Sent back so that replacing a saved estimate does not clear its macros.
  const macros = Object.entries(read.overwrite ?? {}).filter(
    ([, value]) => value !== null,
  );
  return {
    ...part,
    kcal_low: low,
    kcal_high: high,
    // Saved with the estimate, so a guess never reads as the person's own numbers.
    source: guess ? "Guess from food chat" : "Typed by the person",
    ...Object.fromEntries(macros),
  };
}

export function shareText(row: CardDish) {
  const { ate, of } = sentDish(row);
  if (ate === null || of === null) return null;
  const share = (value: number | null) =>
    value === null ? null : (value * ate) / of;
  const fixed = fixedKcal(row);
  if (fixed !== null) return `${displayNumber((fixed * ate) / of)} kcal`;
  if (row.read?.published) return null;
  const range = shownRange(row);
  const text = rangeText(
    share(number(range.low)),
    share(number(range.high)),
    displayNumber,
  );
  return text && `${text} kcal`;
}

const written = z.object({
  entries: z.array(z.unknown()),
  range_not_used: z.array(z.number()).optional(),
});
const refused = z.object({ error: z.object({ code: z.string() }) });

/** `unknown` means the meal may have been saved. */
export async function postDishes(
  body: string,
  person: number,
  timeoutMs: number,
) {
  const unknown = { type: "unknown" } as const;
  try {
    const response = await request("/api/intake/meal-parts", {
      method: "POST",
      headers: { "X-Tare-Person": String(person) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const reply: unknown = await response.json().catch(() => null);
    if (response.status === 200 || response.status === 201) {
      const saved = written.safeParse(reply).data;
      const parts = (JSON.parse(body) as { parts: unknown[] }).parts.length;
      return saved?.entries.length === parts
        ? {
            type: "saved" as const,
            rangeNotUsed: saved.range_not_used !== undefined,
          }
        : unknown;
    }
    const code = refused.safeParse(reply).data?.error.code;
    if (code === "mutation_conflict" || code === "meal_part_deleted")
      return { type: "settled" as const, code };
    const { status } = response;
    return status >= 400 && status < 500 && status !== 408
      ? ({ type: "refused" } as const)
      : unknown;
  } catch {
    return unknown;
  }
}
