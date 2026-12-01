import { z } from "zod";
import {
  type AddStock,
  groceryStockLogSchema,
  purchaseMatches,
} from "../grocy/grocery.ts";

const scale = 1_000_000_000_000n;
const date = z.iso.date();

export function stockMicros(value: string) {
  const [whole, fraction = ""] = value.split(".");
  const micros = Number(`${whole}${fraction.padEnd(6, "0")}`);
  return Number.isSafeInteger(micros) && micros > 0 ? micros : null;
}

export const scaledLineAmount = (delivered: number, stock: number) =>
  BigInt(delivered) * BigInt(stock);

function decimalText(scaled: bigint) {
  return `${scaled / scale}.${String(scaled % scale).padStart(12, "0")}`;
}

export function orderAmount(scaled: bigint) {
  if (scaled <= 0n || scaled >= scale * 10n ** 21n) return null;
  const amount = Number(decimalText(scaled));
  const [decimal = "", exponent = "0"] = amount.toString().split("e");
  const [whole, fraction = ""] = decimal.split(".");
  const shift = 12 + Number(exponent) - fraction.length;
  return shift >= 0 &&
    BigInt(whole + fraction) * 10n ** BigInt(shift) === scaled
    ? amount
    : null;
}

export function receiptMatches(
  add: AddStock,
  product: number,
  total: bigint,
  lines: readonly bigint[],
) {
  const matches = (scaled: readonly bigint[]) =>
    purchaseMatches(
      scaled.map((amount, index) =>
        groceryStockLogSchema.parse({
          ...add,
          amount: decimalText(amount),
          id: index + 1,
          product_id: product,
          transaction_id: "1",
          transaction_type: "purchase",
          undone: 0,
        }),
      ),
      product,
      add,
    );
  return (
    orderAmount(total) === add.amount && matches([total]) && matches(lines)
  );
}

export function bestBefore(purchased: string, days: number | null) {
  if (days === null) return "never";
  const expiry = new Date(`${purchased}T00:00:00Z`);
  expiry.setUTCDate(expiry.getUTCDate() + days);
  const text = expiry.toISOString().split("T")[0];
  return date.safeParse(text).success ? text : null;
}
