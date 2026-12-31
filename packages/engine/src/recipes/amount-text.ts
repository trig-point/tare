import { quantityText, type ServingBasis } from "@tare/nutrition";

export { quantityText } from "@tare/nutrition";

const weightNote = /\s*\(\s*\d+(?:\.\d+)?\s*(?:g|kg|oz|lb)\s*\)\s*$/i;

/** An input's amount in the food's own measure: 4 servings of 1/4 cup dry read "1 cup dry". */
export function servingsText(servings: number, basis: ServingBasis) {
  // A label's own weight, as in "(45 g)", would no longer match the scaled amount.
  const unit = basis.unit.replace(weightNote, "").replace("_", " ");
  return `${quantityText(servings * basis.amount)} ${unit}`;
}
