## Why

Eating out is the hardest part of a nutrition target to plan: menus rarely show protein, and the items that look lean are often not the ones that are cheap for their protein. Tare can hold restaurant items with labeled nutrition so an owner can browse and rank them by protein per calorie and per dollar, test promising orders by weighing them, and keep the winners as saved foods for one-step logging. Tare must stay source-neutral: it defines how restaurant items are stored and accepted, and each install fills them from whatever source its owner chooses.

## What Changes

- New tables for restaurants, their menu items, per-variant prices, and item nutrition labeled `measured`, `published` or `estimated`.
- An owner-only import endpoint that accepts batches of restaurants and items from any source and marks items missing from a complete batch as gone.
- A ranking that scores items by protein per 100 kcal times protein per dollar, exposed through a lunch-picks MCP tool.
- A browse page in the web app: a sortable, filterable table of every live item.
- Recording a weighed order as `measured` nutrition and turning it into a saved eating-out food.
- `docs/restaurants.md` describing the import format and how to bring your own source, with an example built on a made-up restaurant.
- Tare ships no delivery-service client, scraper or data. A feeder for a particular service lives outside the repository.

## Capabilities

### New Capabilities

- `restaurant-items`: storing restaurants, menu items, variant prices and labeled nutrition; the import endpoint; the provenance order.
- `restaurant-picks`: the value score and the lunch-picks MCP tool.
- `restaurant-browse`: the web page that lists, sorts and filters restaurant items.
- `restaurant-measured-foods`: recording weighed nutrition and promoting an item to a saved food.

### Modified Capabilities

None.

## Impact

- `packages/engine`: new migration, queries, an import route, MCP tools.
- `apps/web`: a new route and page; adds `@tanstack/react-table` beside the TanStack Router and Query packages already in use.
- `docs/restaurants.md`: new.
- No change to existing logging, targets or foods beyond creating eating-out foods through the existing food path.
