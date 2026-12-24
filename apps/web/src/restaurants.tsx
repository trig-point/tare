import { useQuery } from "@tanstack/react-query";
import { useTable } from "@tanstack/react-table";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useDeferredValue, useId, useMemo, useState } from "react";
import {
  type BrowseRow,
  blankFilters,
  type ColumnId,
  columns,
  emptyCatalogHint,
  estimateNote,
  type Filters,
  features,
  formatPrice,
  listMessage,
  matchesFilters,
  type Provenance,
  pageSize,
  placeLabels,
  withMiles,
} from "./restaurant-browse.ts";
import {
  type Catalog,
  readRestaurantCatalog,
  restaurantsKey,
} from "./restaurants-api.ts";
import { Button, Input } from "./shared/ui/index.ts";
import "./restaurants.css";

export function Restaurants({
  person,
  online,
}: {
  person: number;
  online: boolean;
}) {
  const catalog = useQuery({
    queryKey: restaurantsKey(person),
    queryFn: ({ signal }) => readRestaurantCatalog(signal),
    enabled: online,
  });
  return (
    <section aria-label="Restaurants" className="restaurants-screen">
      <h1>Restaurants</h1>
      {catalog.data ? (
        <RestaurantBrowser catalog={catalog.data} />
      ) : catalog.isError ? (
        <p role="alert">Couldn’t load restaurants</p>
      ) : (
        <p>{online ? "Loading..." : "Unavailable offline"}</p>
      )}
    </section>
  );
}

const number = (value: number | null, digits = 0) =>
  value === null ? "-" : value.toFixed(digits);

function Cell({ id, row }: { id: ColumnId; row: BrowseRow }) {
  switch (id) {
    case "restaurant":
      return row.restaurant;
    case "item":
      return (
        <>
          {row.item}
          {row.savings_line && (
            <small className="restaurants-savings">{row.savings_line}</small>
          )}
        </>
      );
    case "variant":
      return row.variant || "-";
    case "price":
      return row.price_cents === null ? (
        "-"
      ) : (
        <>
          {formatPrice(row.price_cents)}
          {row.uses_base_price && (
            <span
              className="restaurants-mark"
              title="Item price"
              role="img"
              aria-label="Item price"
            >
              *
            </span>
          )}
        </>
      );
    case "kcal":
      return number(row.kcal);
    case "protein":
      return number(row.protein_g, 1);
    case "carbs":
      return number(row.carbs_g, 1);
    case "fat":
      return number(row.fat_g, 1);
    case "per100":
      return number(row.protein_per_100_kcal, 1);
    case "perDollar":
      return number(row.protein_per_dollar, 1);
    case "score":
      return number(row.value_score, 1);
    case "provenance":
      return <SourceCell row={row} />;
    case "miles":
      return number(row.miles, 1);
    case "lastSeen":
      return row.last_seen.slice(0, 10);
  }
}

function SourceCell({ row }: { row: BrowseRow }) {
  if (row.provenance === null) return "-";
  const { label, range } = estimateNote(row);
  return (
    <>
      <span className="restaurants-source" data-source={row.provenance}>
        {row.provenance}
      </span>
      {label && <small className="restaurants-estimate">{label}</small>}
      {range && <small>{range} kcal</small>}
      {row.source_note && (
        <details>
          <summary>Note</summary>
          {row.source_note}
        </details>
      )}
    </>
  );
}

function NumberField({
  label,
  value,
  onChange,
  disabled,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="restaurants-field">
      <label htmlFor={id}>{label}</label>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        min={0}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint && <small>{hint}</small>}
    </div>
  );
}

export function RestaurantBrowser({
  catalog,
  initialPage = 0,
}: {
  catalog: Catalog;
  initialPage?: number;
}) {
  const [filters, setFilters] = useState<Filters>(blankFilters);
  const set = (change: Partial<Filters>) =>
    setFilters((current) => ({ ...current, ...change }));
  // The list follows this value, so the input stays responsive while 10,000 rows filter.
  const applied = useDeferredValue(filters);
  const places = useMemo(() => placeLabels(catalog), [catalog]);
  const located = useMemo(
    () => withMiles(catalog, applied.place),
    [catalog, applied.place],
  );
  const rows = useMemo(
    () => located.filter((row) => matchesFilters(row, applied)),
    [located, applied],
  );
  const table = useTable({
    features,
    columns,
    data: rows,
    getRowId: (row) => `${row.item_id}:${row.variant}`,
    initialState: {
      sorting: [{ id: "score", desc: true }],
      pagination: { pageIndex: initialPage, pageSize },
    },
  });
  const message = listMessage(catalog.rows.length, rows.length);
  return (
    <>
      <div className="restaurants-filters">
        <Input
          type="search"
          aria-label="Search"
          placeholder="Search restaurant or item"
          value={filters.text}
          onChange={(event) => set({ text: event.target.value })}
        />
        <details>
          <summary>Filters</summary>
          <div className="restaurants-filter-grid">
            <label>
              Place
              <select
                value={filters.place}
                onChange={(event) => set({ place: event.target.value })}
              >
                <option value="">Any</option>
                {places.map((place) => (
                  <option key={place}>{place}</option>
                ))}
              </select>
            </label>
            <NumberField
              label="Max miles"
              value={filters.maxMiles}
              disabled={filters.place === ""}
              hint={filters.place === "" ? "Pick a place first" : undefined}
              onChange={(maxMiles) => set({ maxMiles })}
            />
            <NumberField
              label="Min protein g"
              value={filters.minProtein}
              onChange={(minProtein) => set({ minProtein })}
            />
            <NumberField
              label="Max kcal"
              value={filters.maxKcal}
              onChange={(maxKcal) => set({ maxKcal })}
            />
            <label>
              Source
              <select
                value={filters.provenance}
                onChange={(event) =>
                  set({ provenance: event.target.value as Provenance | "" })
                }
              >
                <option value="">Any</option>
                <option>measured</option>
                <option>published</option>
                <option>estimated</option>
              </select>
            </label>
            <label className="restaurants-check">
              <input
                type="checkbox"
                data-slot="checkbox"
                className="size-4 shrink-0 accent-accent"
                checked={filters.hideWithoutNutrition}
                onChange={(event) =>
                  set({ hideWithoutNutrition: event.target.checked })
                }
              />
              Hide items without nutrition
            </label>
          </div>
        </details>
      </div>
      {message && (
        <p className="restaurants-message">
          {message}
          {catalog.rows.length === 0 && <small>{emptyCatalogHint}</small>}
        </p>
      )}
      {rows.length > 0 && (
        <div className="restaurants-table-wrap">
          <table className="restaurants-table">
            <thead>
              {table.getHeaderGroups().map((group) => (
                <tr key={group.id}>
                  {group.headers.map((header) => {
                    const sorted = header.column.getIsSorted();
                    return (
                      <th
                        key={header.id}
                        scope="col"
                        aria-sort={
                          sorted === "asc"
                            ? "ascending"
                            : sorted === "desc"
                              ? "descending"
                              : "none"
                        }
                      >
                        <button
                          type="button"
                          className="restaurants-sort"
                          onClick={header.column.getToggleSortingHandler()}
                        >
                          {String(header.column.columnDef.header)}
                          {sorted === "asc" && (
                            <ArrowUp aria-hidden="true" size={14} />
                          )}
                          {sorted === "desc" && (
                            <ArrowDown aria-hidden="true" size={14} />
                          )}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getPaginatedRowModel().rows.map((row) => (
                <tr key={row.id}>
                  {row.getAllCells().map((cell) => (
                    <td
                      key={cell.id}
                      data-column={cell.column.id}
                      data-label={String(cell.column.columnDef.header)}
                    >
                      <Cell
                        id={cell.column.id as ColumnId}
                        row={row.original}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > 0 && (
        <nav className="restaurants-pager" aria-label="Pages">
          <Button
            type="button"
            variant="outline"
            disabled={!table.getCanPreviousPage()}
            onClick={() => table.previousPage()}
          >
            Previous
          </Button>
          <span>
            Page {table.state.pagination.pageIndex + 1} of{" "}
            {table.getPageCount()}
          </span>
          <Button
            type="button"
            variant="outline"
            disabled={!table.getCanNextPage()}
            onClick={() => table.nextPage()}
          >
            Next
          </Button>
        </nav>
      )}
    </>
  );
}
