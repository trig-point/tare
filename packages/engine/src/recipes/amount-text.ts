import type { ServingBasis } from "@tare/nutrition";

const fractions = [
  [1, 8],
  [1, 4],
  [1, 3],
  [3, 8],
  [1, 2],
  [5, 8],
  [2, 3],
  [3, 4],
  [7, 8],
] as const;
const tolerance = 1e-6;
const weightNote = /\s*\(\s*\d+(?:\.\d+)?\s*(?:g|kg|oz|lb)\s*\)\s*$/i;

/** Whole numbers and common fractions read as a cook would say them: 1 1/4, 2/3, 900. */
export function quantityText(value: number) {
  const whole = Math.floor(value + tolerance);
  const rest = value - whole;
  if (whole > 0 && Math.abs(rest) < tolerance) return `${whole}`;
  const match = fractions.find(
    ([top, bottom]) => Math.abs(rest - top / bottom) < tolerance,
  );
  if (!match) {
    const rounded = Number(value.toFixed(2));
    // A positive amount never prints as 0.
    return `${rounded === 0 ? Number(value.toPrecision(2)) : rounded}`;
  }
  return `${whole > 0 ? `${whole} ` : ""}${match[0]}/${match[1]}`;
}

/** An input's amount in the food's own measure: 4 servings of 1/4 cup dry read "1 cup dry". */
export function servingsText(servings: number, basis: ServingBasis) {
  // A label's own weight, as in "(45 g)", would no longer match the scaled amount.
  const unit = basis.unit.replace(weightNote, "").replace("_", " ");
  return `${quantityText(servings * basis.amount)} ${unit}`;
}
