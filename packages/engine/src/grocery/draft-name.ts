import { findable } from "../grocy/grocery.ts";
import { fieldsSchema } from "./batch-store.ts";

const plainPrint: Record<string, string> = {
  "½": "1/2",
  "¼": "1/4",
  "¾": "3/4",
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
};
const nameRule = fieldsSchema.shape.name.unwrap().unwrap();

// Printed names may hold characters the product-name rule refuses; drop those so one name cannot fail the receipt.
export function suggestedName(printed: string) {
  const plain = [
    ...printed.replace(/\s+/g, " ").replace(/([0-9])([½¼¾])/g, "$1 $2"),
  ]
    .map((character) => plainPrint[character] ?? character)
    .join("");
  const kept = [...plain]
    .filter((character) => character === " " || findable(character))
    .join("")
    .replace(/ +/g, " ")
    .trim();
  const name = kept.slice(0, nameRule.maxLength ?? kept.length).trim();
  return nameRule.safeParse(name).success ? { name } : {};
}
