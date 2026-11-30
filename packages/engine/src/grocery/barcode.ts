export type BarcodeFormat = "ean_13" | "upc_a" | "ean_8" | "upc_e";

function expandUpcE(code: string) {
  const numberSystem = code[0];
  const manufacturer = code.slice(1, 3);
  const suffix = code[6];
  const check = code[7];
  if (suffix === "0" || suffix === "1" || suffix === "2")
    return `${numberSystem}${manufacturer}${suffix}0000${code.slice(3, 6)}${check}`;
  if (suffix === "3")
    return `${code.slice(0, 4)}00000${code.slice(4, 6)}${check}`;
  if (suffix === "4") return `${code.slice(0, 5)}00000${code[5]}${check}`;
  return `${code.slice(0, 6)}0000${suffix}${check}`;
}

/** Keep raw text first for Grocy lookups and use GTIN-14 as the shared numeric identity. */
export function groceryBarcode(code: string, trustedFormat?: BarcodeFormat) {
  const expanded =
    trustedFormat === "upc_e" && /^[01]\d{7}$/.test(code)
      ? expandUpcE(code)
      : code;
  if (!/^\d{12,14}$/.test(expanded)) return { identity: code, forms: [code] };
  const identity = expanded.padStart(14, "0");
  const forms = new Set([code]);
  for (const length of [12, 13, 14]) {
    const form = identity.slice(-length);
    if (form.padStart(14, "0") === identity) forms.add(form);
  }
  return { identity, forms: [...forms] };
}
