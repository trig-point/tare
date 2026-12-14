## Why

Tare can plan one day's slots, track the pantry and rank restaurant items, but hitting a daily target (for example at least 150 g protein under 2,100 kcal) six or seven days a week still takes a person sitting down every weekend to plan, shop, cook and portion by hand. This change adds a weekly meal-prep planner where an agent does that work: it builds the week from an approved recipe rotation, the pantry, a work delivery budget and the calendar, and Tare checks the arithmetic, records one weekly approval, tracks the prepped containers in the fridge and moves them when the person eats something else.

The tare-v1 change deferred "a numerical pantry-aware meal solver" to after version 1. This is that follow-on, with one change of direction: the agent plans and Tare only scales portions and checks the result. Tare is the checker, not the solver. This change replaces the superseded solver design in MHA-131, MHA-132, MHA-134, MHA-135, MHA-136 and MHA-137 (an ingredient ontology, a recipe corpus, recipe recall, a linear-programming solver, a narrator model and a resampling evaluator); none of that is built.

## What Changes

- A plan week: seven days starting on the prep day (Sunday by default), with per-day day types, free days, and how each weekday's budget is used. Plan settings hold the daily protein floor, kcal ceiling, how many days cooked food keeps, and the spending limits.
- Planning ahead: `plan_slot`, `read_day_plan` and `read_plan` accept a future day inside a week that has not ended, so an agent fills the week through the same planned items used today.
- A week checker that sums each day's planned nutrition and rejects any day that misses the protein floor or passes the kcal ceiling. Tare never picks meals.
- A small recipe rotation written as raw or dry inputs in household measures or raw grams. Tare scales a recipe so each of N equal containers fits a slot, computes nutrition from the inputs' labels, and saves a per-container food. Nobody weighs cooked food.
- Recipe drafts and the one weekly approval arrive as Tare questions with Approve or Change with a note. An order added or changed after the week is approved gets its own confirmation instead of a second week approval. Once the last five drafts were approved unchanged, new recipes join with a notice and a one-tap drop.
- Fridge containers with a spoil-by date. Marking a batch prepped consumes its bound ingredients through the existing pantry delivery path. When the person logs something other than the planned container, Tare moves it to the next slot it fits before it spoils, or tells the person to freeze it that night.
- A work delivery budget: a fixed amount per weekday, spendable only Monday to Friday in set windows and delivered to work. The plan decides per weekday whether it buys groceries or a lunch; a toss-up day becomes the morning question "Order lunch today? It fits the plan."
- Order intents with shelf-life timing (staples and frozen any weekday, fresh items timed to still be good on prep day) and a pluggable payer, so the work budget or the person's own card can pay.
- A delivery-order contract for a private driver: Tare lists approved orders that are due and records what was placed. Tare ships no delivery-service client. Auto-ordering is off by default; lunch orders keep a confirmation for each order.
- A Week page in the web app, a read tool that gives an agent everything it needs to build the week, and `docs/meal-planning.md` with a made-up example.

## Capabilities

### New Capabilities

- `week-plan`: plan settings, the plan week and its days, planning future days, the week checker, the week context read for agents and the Week page.
- `week-approval`: the approval record, the "Approve this week?" question and what approval does and does not cover.
- `prep-recipes`: the recipe rotation, inputs in household measures, scaling to N containers, recipe drafts and the graduation rule.
- `prep-containers`: prep batches, ingredient consumption at prep, container states, spoil-by, off-plan moves and the freeze notice.
- `meal-plan-orders`: payers and the work budget, weekday budget use, order intents and shelf-life timing, the lunch question, the driver contract, confirm-each lunch orders and the over-limit ask.

### Modified Capabilities

None in `openspec/specs/`, which has no published capabilities yet. This change extends the `meal-plan` capability of the `tare-v1` change (future-day planned items and container-aware meal actions) and the `pantry-inventory` capability of the `pantry-grocy` change (consumption requests that come from a prep batch instead of an intake).

## Impact

- `packages/engine`: new migrations, queries, operations, question kinds and three scheduled jobs (the morning lunch question, the container sweep, and closing order windows, which cancels unplaced orders and marks unreported ones uncertain); changes to `plan_slot`, `read_day_plan`, `read_plan` and `planned_item_action`; consumption requests gain a batch source.
- `packages/nutrition`: pure functions for the week checker totals and for scaling recipe inputs.
- `apps/web`: a Week page, a prep view, and answer controls for the new question kinds.
- `docs/meal-planning.md`: new, including the driver contract.
- No new runtime dependency is expected; the work builds on the operation registry, the job runner (croner), the questions queue, the pantry delivery path, the food creation path and restaurant picks.
- Out of this repository, as tasks 7.1 and 7.2a to 7.2c in the owner's private tooling repository: the agent skill that builds the week and drafts recipes, and the private driver that places delivery orders. Before the driver places any order without a person confirming it, the operator records a spending ruling outside the repository; until then `auto_order` stays off.
