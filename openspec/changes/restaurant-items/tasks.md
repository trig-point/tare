## 1. Storage and import

- [x] 1.1 Restaurant, item, variant price and nutrition tables with the provenance order, plus the owner-only import endpoint with complete and partial batches and gone marking, in one transaction per batch; two-user test. Builds on the engine's migrations, TypeSQL queries and Hono routes; no package, the import format is Tare's own. (complexity: judgment) (gate: none) Done: #307, merge d2fd5b5 (MHA-442). Restaurant, item, variant and distance tables (migration 0075) and `import_restaurant_items`, one transaction per batch; gone marking also covers variants. Open: nothing for this row.

## 2. Using the catalog

- [x] 2.1 Value score (protein per 100 kcal times protein per dollar, per-variant price) and the lunch-picks MCP tool with filters and provenance on every result; two-user test. Builds on the engine's MCP server. (depends on: 1.1) (complexity: standard) (gate: none) Done: #308, merge 8c88c83 (MHA-444). `list_restaurant_picks` over HTTP and MCP, ranked by the value score, with filters and provenance; a variant with no price uses the item's base price and says so. Open: nothing for this row.
- [x] 2.2 Browse page: a sortable, filterable table of live items at phone width, reading the catalog through an owner-scoped route; two-user test. Integrate @tanstack/react-table beside the app's TanStack Router and Query. (depends on: 1.1, 2.1) (complexity: standard) (gate: none) Done: #309, merge 45fb654 (MHA-443). The Restaurants page with `@tanstack/react-table` over the browser-only `list_restaurant_catalog` read. Open: rendering a full catalog was slow, fixed by 2.4.
- [x] 2.3 Record measured nutrition for an item and promote it to a linked eating-out food, updating the same food on a second promotion; two-user test. Builds on the existing eating-out foods and food creation path. (depends on: 1.1) (complexity: judgment) (gate: none) Done: #312, merge 6e73419 (MHA-445). `record_restaurant_measurement` and `promote_restaurant_variant` (migration 0076). Not covered: gone checks, un-promote, a web screen and automatic food refresh.
- [x] 2.4 Browse page renders only the rows in view: page or virtualize the table with TanStack Table's pagination or TanStack Virtual, and defer the text filter, so a full catalog of about 10,000 rows no longer freezes the browser; test with a 10,000-row made-up catalog. Builds on the 2.2 table. (depends on: 2.2) (complexity: standard) (gate: none) Done: #388, merge efcb3ff (MHA-507). 50 rows a page with TanStack Table pagination, the filters deferred with useDeferredValue, distances computed once per catalog and place; render test with a 10,000-row made-up catalog. Not covered: click handlers and a filter match past page 1 (no DOM test harness).
- [x] 2.5 SPIKE (no PR): decide how picks suggest holding a high-calorie default topping (oil, mayo) and show the saving: where per-topping nutrition lives, published values only with provenance, the saving threshold, and how a held topping is logged; then file one-PR tasks for the build. Builds on the 2.1 picks and the 2.3 variant foods. (depends on: 2.1, 2.3) (complexity: judgment) (gate: none) Done: decided Dec 24 (MHA-511). Always suggest, half portions and cheese included, published values only. The build is 2.6 to 2.8.
- [x] 2.6 Lunch picks say what leaving off or halving a heavy topping saves. From 2.5. Published values only, with where they came from. Builds on the 2.1 picks; no package. (depends on: 2.5) (complexity: judgment) (gate: none) Done: #426, merge 6c81220 (MHA-548). Open: nothing for this row.
- [x] 2.7 Log a lunch pick with a topping left off or halved, at the lower numbers. From 2.5. Builds on 2.6's saved toppings and the 2.3 variant foods; no package. (depends on: 2.6) (complexity: judgment) (gate: none) Done: #429, merge 21830cb (MHA-549). Open: nothing for this row.
- [x] 2.8 Send published topping calories to Tare from the owner's menu tool; a PR in the owner's separate private tooling repository, not this one. From 2.5. (depends on: 2.6) (complexity: standard) (gate: none) Done: a private pull request, merged Dec 24 (MHA-550). Not covered: variants with no published topping values show no saving.

## 3. Bringing your own source

- [x] 3.1 docs/restaurants.md: the import format, provenance order, gone handling, and how to bring your own source, with an example batch for a made-up restaurant. No package, documentation only. (depends on: 1.1) (complexity: mechanical) (gate: none) Done: #310, merge 3c04cd2 (MHA-446). `docs/restaurants.md` with a made-up two-restaurant batch, linked from the README; the example is checked against the import schema. Open: nothing for this row.
- [x] 3.2 Private feeder (a PR in the owner's separate private tooling repository, not this one): push the owner's private menu catalog to the import endpoint after each crawl, with per-variant prices. Builds on the owner's existing private menu tool. (depends on: 1.1) (complexity: standard) (gate: none) Done: a private pull request (MHA-447). A push command sends the owner's catalog to the import endpoint; a partial crawl sends a partial batch, so nothing is marked gone from it. Open: nothing for this row.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "MHA-442", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "MHA-444", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "MHA-443", "noPr": null, "dependsOn": ["1.1", "2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": "MHA-445", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": "MHA-507", "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": "none" },
    { "task": "2.5", "ticket": "MHA-511", "noPr": "SPIKE", "dependsOn": ["2.1", "2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "MHA-548", "noPr": null, "dependsOn": ["2.5"], "complexity": "judgment", "gate": "none" },
    { "task": "2.7", "ticket": "MHA-549", "noPr": null, "dependsOn": ["2.6"], "complexity": "judgment", "gate": "none" },
    { "task": "2.8", "ticket": "MHA-550", "noPr": null, "dependsOn": ["2.6"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "MHA-446", "noPr": null, "dependsOn": ["1.1"], "complexity": "mechanical", "gate": "none" },
    { "task": "3.2", "ticket": "MHA-447", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
