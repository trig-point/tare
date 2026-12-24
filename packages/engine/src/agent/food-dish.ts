import { savedDish } from "../logging/shared-dish.ts";
import type { OperationDependencies } from "../operations/registry.ts";
import { cleanDish, type ReadDish, type RowDish } from "./food-contract.ts";

/**
 * Reads a dish against the person's saved dishes. A sent range was typed by the person
 * unless marked a guess, which any saved range or published dish replaces.
 */
export function readDish(
  { database }: OperationDependencies,
  userId: number,
  sent: RowDish,
): ReadDish {
  const { guess, ...fields } = cleanDish(sent);
  const { dish, place } = fields;
  const find = (rangeSent: boolean) =>
    dish && place
      ? savedDish(database, userId, dish, place, rangeSent)
      : undefined;
  const reuse = find(false);
  const target = find(true);
  // A published dish with unknown calories: a write with no range still reuses the estimate.
  const published =
    target &&
    target.provenance !== "estimated" &&
    reuse?.provenance !== "estimated"
      ? {
          kcal:
            reuse && reuse.provenance !== "estimated"
              ? reuse.kcal
              : target.kcal,
        }
      : null;
  const saved =
    reuse?.provenance === "estimated" &&
    reuse.kcal_low !== null &&
    reuse.kcal_high !== null
      ? { low: reuse.kcal_low, high: reuse.kcal_high }
      : null;
  const overwrite =
    target?.provenance === "estimated"
      ? {
          protein_g: target.protein_g,
          carbs_g: target.carbs_g,
          fat_g: target.fat_g,
          fiber_g: target.fiber_g,
        }
      : null;
  // The writer ignores a sent range for any published dish, so one is kept only to be shown.
  const fixed =
    (published !== null && (guess || published.kcal !== null)) ||
    (saved !== null && (guess || overwrite === null));
  const typed = !fixed && (fields.low !== null || fields.high !== null);
  return {
    ...fields,
    low: typed ? fields.low : (saved?.low ?? null),
    high: typed ? fields.high : (saved?.high ?? null),
    origin: published
      ? "published"
      : typed
        ? guess
          ? "guess"
          : "typed"
        : saved
          ? "saved"
          : null,
    published,
    saved,
    overwrite,
  };
}
