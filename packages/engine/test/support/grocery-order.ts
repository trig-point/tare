export const cutoff = "2026-11-30T04:59:59Z";
export const delivered = "2026-11-30T05:00:00Z";
export const enabled = { doordash: true, instacart: false };
const issuer = "doordash" as const;
export const identity = { issuer, source_order_id: "receipt-1" };
export const orderLine = (index: number, delivered_quantity = "1.000001") => ({
  source_line_id: `line-${index}`,
  name: `Example product ${index}`,
  issuer_product_id: `sku-${index}`,
  pack_text: "",
  delivered_quantity,
});
export const orderPayload = {
  ...identity,
  placed_at: delivered,
  delivered_at: delivered,
  lines: [orderLine(0)],
};
