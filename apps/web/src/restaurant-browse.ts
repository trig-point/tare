import {
  type ColumnDef,
  createPaginatedRowModel,
  createSortedRowModel,
  type Row,
  rowPaginationFeature,
  rowSortingFeature,
  tableFeatures,
} from "@tanstack/react-table";
import { rangeText } from "./range-text.ts";
import type { Catalog, CatalogRow } from "./restaurants-api.ts";

export type Provenance = NonNullable<CatalogRow["provenance"]>;
export type BrowseRow = CatalogRow & { miles: number | null };
export type Filters = {
  text: string;
  place: string;
  maxMiles: string;
  minProtein: string;
  maxKcal: string;
  provenance: Provenance | "";
  hideWithoutNutrition: boolean;
};
export const blankFilters: Filters = {
  text: "",
  place: "",
  maxMiles: "",
  minProtein: "",
  maxKcal: "",
  provenance: "",
  hideWithoutNutrition: false,
};

export const emptyCatalogMessage = "No restaurant items imported yet";
export const emptyCatalogHint = "Send them to /api/restaurant-items/import";
export const noMatchesMessage = "No matching items";

/** The line to show instead of rows: the empty-catalog text only when nothing was imported. */
export function listMessage(imported: number, shown: number) {
  if (imported === 0) return emptyCatalogMessage;
  return shown === 0 ? noMatchesMessage : null;
}

/** The chosen place's saved miles, else the nearest saved distance. */
export function withMiles(catalog: Catalog, place: string): BrowseRow[] {
  const nearest = new Map<number, number>();
  const chosen = new Map<number, number>();
  for (const { restaurant_id, place: label, miles } of catalog.distances) {
    const best = nearest.get(restaurant_id);
    if (best === undefined || miles < best) nearest.set(restaurant_id, miles);
    if (label === place) chosen.set(restaurant_id, miles);
  }
  const source = place === "" ? nearest : chosen;
  return catalog.rows.map((row) => ({
    ...row,
    miles: source.get(row.restaurant_id) ?? null,
  }));
}

export function placeLabels(catalog: Catalog) {
  return [...new Set(catalog.distances.map(({ place }) => place))].sort();
}

function limit(value: string) {
  const parsed = value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function matchesFilters(row: BrowseRow, filters: Filters) {
  const needle = filters.text.trim().toLowerCase();
  if (
    needle !== "" &&
    ![row.restaurant, row.item, row.category, row.description].some((field) =>
      field?.toLowerCase().includes(needle),
    )
  )
    return false;
  // A saved place keeps only restaurants that have a distance for it.
  if (filters.place !== "" && row.miles === null) return false;
  const maxMiles = limit(filters.maxMiles);
  if (
    filters.place !== "" &&
    maxMiles !== null &&
    (row.miles === null || row.miles > maxMiles)
  )
    return false;
  const minProtein = limit(filters.minProtein);
  if (
    minProtein !== null &&
    (row.protein_g === null || row.protein_g < minProtein)
  )
    return false;
  const maxKcal = limit(filters.maxKcal);
  if (maxKcal !== null && (row.kcal === null || row.kcal > maxKcal))
    return false;
  if (filters.provenance !== "" && row.provenance !== filters.provenance)
    return false;
  return !(filters.hideWithoutNutrition && row.kcal === null);
}

/** Whole cents as a plain amount; no currency symbol because the install sets its own. */
export function formatPrice(cents: number) {
  return (cents / 100).toFixed(2);
}

export function formatKcalRange(
  row: Pick<BrowseRow, "kcal_low" | "kcal_high">,
) {
  return rangeText(row.kcal_low, row.kcal_high, (value) =>
    String(Math.round(value)),
  );
}

/** What marks a row's nutrition as an estimate; published and measured rows show neither part. */
export function estimateNote(row: BrowseRow) {
  if (row.provenance !== "estimated") return { label: null, range: null };
  return { label: row.label, range: formatKcalRange(row) };
}

export const pageSize = 50;

export const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  rowPaginationFeature,
  paginatedRowModel: createPaginatedRowModel(),
});

export type ColumnId =
  | "restaurant"
  | "item"
  | "variant"
  | "price"
  | "kcal"
  | "protein"
  | "carbs"
  | "fat"
  | "per100"
  | "perDollar"
  | "score"
  | "provenance"
  | "miles"
  | "lastSeen";

function compareValues(
  rowA: Row<typeof features, BrowseRow>,
  rowB: Row<typeof features, BrowseRow>,
  columnId: string,
) {
  const left = rowA.getValue<string | number>(columnId);
  const right = rowB.getValue<string | number>(columnId);
  if (typeof left === "string" && typeof right === "string")
    return left.localeCompare(right);
  return Number(left) - Number(right);
}

const column = (
  id: ColumnId,
  header: string,
  value: (row: BrowseRow) => string | number | null,
  descFirst = true,
): ColumnDef<typeof features, BrowseRow> => ({
  id,
  header,
  sortDescFirst: descFirst,
  // Null becomes undefined: the table pushes only undefined to the end in both directions.
  accessorFn: (row) => value(row) ?? undefined,
  sortUndefined: "last",
  sortFn: compareValues,
});

export const columns = [
  column("restaurant", "Restaurant", (row) => row.restaurant, false),
  column("item", "Item", (row) => row.item, false),
  column("variant", "Variant", (row) => row.variant || null, false),
  column("price", "Price", (row) => row.price_cents),
  column("kcal", "kcal", (row) => row.kcal),
  column("protein", "Protein g", (row) => row.protein_g),
  column("carbs", "Carbs g", (row) => row.carbs_g),
  column("fat", "Fat g", (row) => row.fat_g),
  column("per100", "Protein per 100 kcal", (row) => row.protein_per_100_kcal),
  column("perDollar", "Protein per dollar", (row) => row.protein_per_dollar),
  column("score", "Value score", (row) => row.value_score),
  column("provenance", "Source", (row) => row.provenance, false),
  column("miles", "Miles", (row) => row.miles, false),
  column("lastSeen", "Last seen", (row) => row.last_seen),
];
