import { type BarcodeFormat, groceryBarcode } from "./barcode.ts";

export function strictBarcodeKey(code: string, trustedFormat?: BarcodeFormat) {
  const { identity, forms } = groceryBarcode(code, trustedFormat);
  if (
    /^2\d{7}$/.test(code) ||
    forms.some((form) => /^(02|04|2\d)\d{10,11}$/.test(form))
  )
    return { kind: "refused", reason: "barcode_prefix" } as const;
  if (!/^(\d{8}|\d{14})$/.test(identity))
    return { kind: "exact", key: code } as const;
  const sum = [...identity]
    .reverse()
    .reduce(
      (total, digit, index) =>
        total + Number(digit) * (index % 2 === 0 ? 1 : 3),
      0,
    );
  return sum % 10 === 0
    ? ({ kind: "retail", key: identity } as const)
    : ({ kind: "refused", reason: "barcode_check_digit" } as const);
}
