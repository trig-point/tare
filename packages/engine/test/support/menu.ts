import assert from "node:assert/strict";
import type { twoUsers } from "./two-users.ts";

export const facts = (kcal: number, protein_g: number, extra = {}) => ({
  kcal,
  protein_g,
  provenance: "published",
  source_note: "menu",
  ...extra,
});
export const option = (variant: string, cents?: number, info?: object) => ({
  variant,
  price_cents: cents,
  nutrition: info,
});
export const item = (name: string, variants: unknown[], category?: string) => ({
  source_id: name,
  name,
  category,
  variants,
});
export const bowl = (name: string, grams: number, kcal: number, usd: number) =>
  item(name, [option("", usd * 100, facts(kcal, grams))]);
export const menu = (items: unknown[], name = "Diner", places = {}) => ({
  source: "example-source",
  source_id: name,
  name,
  distances: Object.entries(places).map(([place, miles]) => ({ place, miles })),
  complete: true,
  items,
});

export function importer(setup: Awaited<ReturnType<typeof twoUsers>>) {
  return async (restaurants: unknown[], person = setup.admin) => {
    const response = await person.request("/api/restaurant-items/import", {
      method: "POST",
      body: JSON.stringify({ restaurants }),
    });
    assert.equal(response.status, 200);
  };
}
