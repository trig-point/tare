import { savedDish } from "../logging/shared-dish.ts";
import type { OperationDependencies } from "../operations/registry.ts";
import { cleanDish, type ReadDish, type RowDish } from "./food-contract.ts";

/**
 * Reads a dish against the person's saved dishes. A sent range is one the person typed;
 * a published dish with known calories drops it.
 */
export function readDish(
  { database }: OperationDependencies,
  userId: number,
  sent: RowDish,
): ReadDish {
  const fields = cleanDish(sent);
  const { dish, place } = fields;
  const find = (rangeSent: boolean) =>
    dish && place
      ? savedDish(database, userId, dish, place, rangeSent)
      : undefined;
  const reuse = find(false);
  const target = find(true);
  const published =
    target && target.provenance !== "estimated"
      ? {
          kcal:
            reuse && reuse.provenance !== "estimated"
              ? reuse.kcal
              : target.kcal,
        }
      : null;
  const saved =
    !published &&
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
  const fixed = published !== null && published.kcal !== null;
  const typed = !fixed && (fields.low !== null || fields.high !== null);
  return {
    ...fields,
    low: typed ? fields.low : fixed ? null : (saved?.low ?? null),
    high: typed ? fields.high : fixed ? null : (saved?.high ?? null),
    origin: published ? "published" : typed ? "typed" : saved ? "saved" : null,
    published,
    saved,
    overwrite,
  };
}
