## Context

Tare already logs eating-out meals and saves restaurant foods (an eating-out flag on foods, regular meals for repeat orders). It has no catalog of restaurant menus. On the reference install, an owner-run tool outside the repository already keeps a private menu catalog of nearby restaurants with nutrition labeled published or estimated, and proved the value score below by hand. This change brings the generic half of that into Tare without bringing any service-specific code.

## Goals / Non-Goals

**Goals:**

- One storage shape for restaurant items that any source can fill.
- Provenance on every nutrition number, with a fixed precedence.
- Ranking, browsing and promotion to a food built on that storage.
- Documentation good enough that another owner can write a feeder.

**Non-Goals:**

- Any delivery-service client, scraper, credentials or bundled menu data.
- Ordering food from Tare.
- Estimating nutrition inside Tare. Estimates arrive from the source already labeled.

## Decisions

- **Push, not pull.** Sources push batches to an owner-only import endpoint. Tare never calls out to a menu source. Alternative considered: Tare reads a feeder's database file. Rejected because the feeder may run on another machine and because a push keeps Tare's code free of any source.
- **Driver-style boundary.** Tare defines the batch format and the rules (upsert by source key, gone marking, provenance order); how a batch is produced is the owner's call. The docs name example source kinds without shipping any.
- **Source keys.** Restaurants and items carry the source's own stable id plus a source name, so re-imports upsert instead of duplicating. Tare ids stay internal.
- **Gone, not deleted.** An item absent from a batch the source marks complete gets a gone time and stays, so measured nutrition and links to foods survive menu churn. A batch marked partial never marks anything gone.
- **Provenance order.** `measured` over `published` over `estimated`. A write with a lower provenance than the stored one for the same item and variant is refused. Inside an import batch the refused record is skipped and counted rather than failing the batch, because every routine push after the first weighed item would otherwise fail. A menu import never writes nutrition rows unless the batch carries nutrition, and then under the same rule.
- **One row per variant.** Price and nutrition live together on one row per (item, variant), with the empty variant meaning the item itself, so a size's nutrition can only pair with its own price. A price-only or nutrition-only update keeps the other half. Nutrition and price both key on (item, variant). Ranking uses the price of the same variant as the nutrition, falling back to the item's base price only when the variant has no price, and says so. This fixes a mismatch seen in the prototype, where a large size's nutrition was paired with a small size's price.
- **Value score.** Protein per 100 kcal times protein per dollar. Ranking by either alone misleads: per dollar favors large calorie-heavy portions, per calorie favors expensive small plates.
- **Browse page uses TanStack Table**, chosen by the owner, next to the TanStack Router and Query packages the app already uses. Sorting and filtering run client-side over the owner's items; the catalog is small enough (thousands of rows) to send at once.
- **Promotion reuses eating-out foods.** A measured or published item variant becomes a saved eating-out food through the existing food path with label provenance, linked to that variant; estimates are never promoted. Each variant gets its own food.

## Risks / Trade-offs

- [A source's terms may forbid storing its data] → Tare ships no source; the docs tell owners to follow each source's terms. Each owner decides for their own install.
- [Stale menus] → Items record last seen; the browse page shows it; the feeder decides how often to push.
- [Large batches] → The HTTP import accepts up to 1 MiB, enough for one complete menu of a few thousand items; feeders chunk by restaurant. The MCP endpoint keeps its smaller cap, so feeders use HTTP.
- [Estimates read as facts] → Provenance is shown on every row and in every tool result; estimates are labeled worth testing.
