## 1. Storage and import

- [ ] 1.1 Restaurant, item, variant price and nutrition tables with the provenance order, plus the owner-only import endpoint with complete and partial batches and gone marking, in one transaction per batch; two-user test. Builds on the engine's migrations, TypeSQL queries and Hono routes; no package, the import format is Tare's own. (complexity: judgment) (gate: none)

## 2. Using the catalog

- [ ] 2.1 Value score (protein per 100 kcal times protein per dollar, per-variant price) and the lunch-picks MCP tool with filters and provenance on every result; two-user test. Builds on the engine's MCP server. (depends on: 1.1) (complexity: standard) (gate: none)
- [ ] 2.2 Browse page: a sortable, filterable table of live items at phone width, reading the catalog through an owner-scoped route; two-user test. Integrate @tanstack/react-table beside the app's TanStack Router and Query. (depends on: 1.1, 2.1) (complexity: standard) (gate: none)
- [ ] 2.3 Record measured nutrition for an item and promote it to a linked eating-out food, updating the same food on a second promotion; two-user test. Builds on the existing eating-out foods and food creation path. (depends on: 1.1) (complexity: judgment) (gate: none)
- [x] 2.4 Browse page renders only the rows in view: page or virtualize the table with TanStack Table's pagination or TanStack Virtual, and defer the text filter, so a full catalog of about 10,000 rows no longer freezes the browser; test with a 10,000-row made-up catalog. Builds on the 2.2 table. (depends on: 2.2) (complexity: standard) (gate: none) Done: #388, merge efcb3ff (MHA-507). 50 rows a page with TanStack Table pagination, the filters deferred with useDeferredValue, distances computed once per catalog and place; render test with a 10,000-row made-up catalog. Not covered: click handlers and a filter match past page 1 (no DOM test harness).
- [ ] 2.5 SPIKE (no PR): decide how picks suggest holding a high-calorie default topping (oil, mayo) and show the saving: where per-topping nutrition lives, published values only with provenance, the saving threshold, and how a held topping is logged; then file one-PR tasks for the build. Builds on the 2.1 picks and the 2.3 variant foods. (depends on: 2.1, 2.3) (complexity: judgment) (gate: none)

## 3. Bringing your own source

- [ ] 3.1 docs/restaurants.md: the import format, provenance order, gone handling, and how to bring your own source, with an example batch for a made-up restaurant. No package, documentation only. (depends on: 1.1) (complexity: mechanical) (gate: none)
- [ ] 3.2 Private feeder (a PR in the owner's separate private tooling repository, not this one): push the owner's private menu catalog to the import endpoint after each crawl, with per-variant prices. Builds on the owner's existing private menu tool. (depends on: 1.1) (complexity: standard) (gate: none)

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
    { "task": "3.1", "ticket": "MHA-446", "noPr": null, "dependsOn": ["1.1"], "complexity": "mechanical", "gate": "none" },
    { "task": "3.2", "ticket": "MHA-447", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
