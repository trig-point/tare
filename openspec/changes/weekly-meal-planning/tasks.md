## 1. Week model and checker

- [ ] 1.1 Plan settings (protein floor and kcal ceiling defaulting to today's target, prep weekday, keep days, free days per week, graduation count) and the plan week with its seven days, states, revision and change note, with owner-only operations to read and save settings, start a week idempotently, and set a day's free flag and budget use; two-user test. Builds on the plan module (day types, `day_type_choices`), the daily target reader and the operation registry. (complexity: standard) (gate: none)
- [ ] 1.2 Plan future days: an optional `day` on `plan_slot` and `read_day_plan`, limited to today or a day inside the current draft or approved week, using that day's selected template and advancing the week revision; calls without `day` behave as before; two-user test. Builds on `plan_slot`, `read_day_plan`, `selectedTemplate` and `set_day_type`, which already takes a day. (depends on: 1.1) (complexity: standard) (gate: none)
- [ ] 1.3 Week checker: a pure per-day totals and reasons function in `packages/nutrition` (`protein_short`, `kcal_over`, `unknown_nutrition`, `empty_slot`, free days skipped, lunch days at the slot's share, toss-up days checked both ways) and the `check_week` operation that gathers planned items and meal-kit nutrition state; two-user test. Builds on `packages/nutrition`, planned items and `mealNutritionState`. (depends on: 1.1, 1.2) (complexity: standard) (gate: none)

## 2. Recipes and batches

- [ ] 2.1 Rotation recipes: tables for recipes and inputs (raw grams or servings of the food's household measure, optional note, optional Grocy recipe id), nutrition computed from inputs by extracting the ingredient arithmetic of `save_batch_food` into a shared function, and owner-only save, list, drop and restore operations with revisions; two-user test. Builds on `packages/engine/src/foods/create.ts` and its food reference checks. (complexity: standard) (gate: none)
- [ ] 2.2 `plan_batch`: scale a recipe to N containers for a slot's kcal share with step rounding (a pure function in `packages/nutrition`), save the per-container food through the existing food creation path with a mutation id, and write the batch and its `planned_prep` container rows on the week's prep day; two-user test. Builds on `saveFoodOnce` in the food creation path and 2.1's input arithmetic. (depends on: 1.2, 2.1) (complexity: standard) (gate: none)
- [ ] 2.3 `recipe_draft` and `recipe_joined` question kinds with the graduation rule: saving a draft raises the draft question, Approve and Change with a note update the recipe, the count of first-answer approvals resets on Change, graduated recipes join with a Keep or Drop notice, and the Questions screen renders both kinds; two-user test. Builds on the questions kinds registry and `apps/web/src/questions.tsx`. (depends on: 1.1, 2.1) (complexity: standard) (gate: none)

## 3. Orders and approval

- [ ] 3.1 Payers, spending limits and order intents: payers in plan settings (daily amount, weekdays, windows, delivery label, channels), overage cap, tip rule and `auto_order` defaulting to off; intents and lines with freshness classes and keep days; the per-day payer budget rule; and the shelf-life timing check as a pure function that approval runs beside the week checker; two-user test. Builds on 1.1's plan settings and the operation registry; no package, the payer model is Tare's own. (depends on: 1.1) (complexity: standard) (gate: none)
- [ ] 3.2 Week approval write path: approve in one transaction with the revision check, the week checker and timing check rerun, the content hash over order intents and toss-up lunches, mutation id replay, and per-intent approval tracking so later order changes stay unapproved while container moves never need approval; two-user test. Builds on 1.3, 3.1 and the mutation-id pattern of the food creation path. (depends on: 1.3, 3.1) (complexity: judgment) (gate: none)
- [ ] 3.3 `submit_week` and the `approve_week` question kind: submit rejects a failing week, raises "Approve this week?" and supersedes an older one; Approve calls 3.2; Change with a note moves the week to `changes_requested`; the question is superseded when the revision changes; the Questions screen shows both answers and the note field; two-user test. Builds on the questions kinds registry and 3.2. (depends on: 3.2) (complexity: standard) (gate: none)

## 4. Fridge containers

- [ ] 4.1 Container write path: link a container when its food is placed (at most one open planned item each, over-placement rejected), mark it eaten inside `planned_item_action`'s transaction, unlink on skip and through an unlink function the sweep calls, and owner-only move, freeze and discard operations with revisions and mutation ids that advance the week revision; two-user test. Builds on `applyMealAction`, `plan_slot` and the intake slot assignment. (depends on: 1.2, 2.2) (complexity: judgment) (gate: none)
- [ ] 4.2 `mark_batch_prepped`: in one transaction with a mutation id, move containers to the fridge with spoil-by from the keep setting and create one consumption request per bound input with the batch as its source in place of an intake, reporting unbound inputs; dispatch and reconcile stay unchanged; two-user test. Builds on `pantry_requests`, the pantry dispatcher and reconcile operations. (depends on: 2.2) (complexity: judgment) (gate: none)
- [ ] 4.3 Off-plan sweep and freeze notice: a job every 15 minutes and at each person's day end skips and unlinks a container's item whose slot ended with other intake logged there, moves unplaced fridge containers to the earliest later fitting slot before spoil-by (checker must still pass, may bump a meal-kit meal or an unclaimed lunch-order day, never another container), and raises a `freeze_container` notice when nothing fits; two-user test. Builds on the croner job runner, 4.1's move operation, the week checker and the questions kinds registry. (depends on: 1.3, 3.1, 4.1) (complexity: judgment) (gate: none)

## 5. Budget days and ordering

- [ ] 5.1 `order_lunch_today` question and job: on toss-up days of an approved week, raise "Order lunch today? It fits the plan." when the first lunch window opens; Yes creates the approved lunch intent and unlinks the lunch container for the sweep; No keeps the plan; supersede at the last window's close; two-user test. Builds on the croner job runner, the questions kinds registry, 3.2's approval and 4.1's unlink. (depends on: 3.2, 4.1) (complexity: standard) (gate: none)
- [ ] 5.2 Driver contract: agent-callable list due orders, claim with a mutation id (`placing`, never handed out twice), report `placed`, `failed` or `over_limit`, turn placing intents `uncertain` after their window, an owner resolve operation, and the driver contract section of `docs/meal-planning.md` with a made-up example; two-user test. Builds on agent service tokens, the operation registry and the uncertain-and-reconcile pattern of pantry consumption; no package, Tare ships no delivery-service client. (depends on: 3.2) (complexity: judgment) (gate: none)
- [ ] 5.3 `confirm_order` and `order_over_limit` question kinds: a reported lunch cart, or a grocery cart while `auto_order` is off, needs Yes before it is claimable; an over-limit cart needs Approve once; a changed cart needs a new answer; the Questions screen renders both; two-user test. Builds on the questions kinds registry and 5.2. (depends on: 5.2) (complexity: judgment) (gate: none)

## 6. Agent and app surfaces

- [ ] 6.1 `read_week_context`: one owner-scoped read composing plan settings, the week and its change note, day types, slot shares, rotation recipes, batches and containers, meals on hand, pantry suggestion context, the shopping list below minimums, payers and restaurant picks, marking unavailable parts as unavailable; two-user test. Builds on `pantry_suggestion_context`, `refresh_shopping_list`, `list_meals_on_hand`, `list_restaurant_picks` and `read_day_plan`. (depends on: 1.1, 2.2, 3.1) (complexity: standard) (gate: none)
- [ ] 6.2 Week page: days with slots, planned items, totals and checker results, batches with inputs in household measures, containers with spoil-by, budget use and order intents, and the approval state, at phone width, reading through an owner-scoped route; two-user test. Builds on TanStack Router and Query and the components in `apps/web/src/slots.tsx`. (depends on: 1.3, 2.2, 3.1) (complexity: standard) (gate: none)
- [ ] 6.3 Prep view on the Week page: each batch's scaled inputs as a cooking list, a Mark prepped action, and Move, Freeze and Discard actions on fridge containers. Builds on 4.1 and 4.2's operations and 6.2's page. (depends on: 4.1, 4.2, 6.2) (complexity: standard) (gate: none)
- [ ] 6.4 `docs/meal-planning.md`: the weekly flow for a made-up person and week, plan settings, the agent's build loop with `read_week_context`, recipe drafts and graduation, the off-plan rule, payers and the open grocery-store question, and the Saturday low-staples check with shopping minimums and Grocy scanning. No package, documentation only. (depends on: 2.3, 3.3, 4.3, 5.1, 5.3, 6.1) (complexity: standard) (gate: none)

## 7. Private tooling

- [ ] 7.1 Week-building agent skill (a PR in the owner's separate private tooling repository, not this one): each week, read `read_week_context`, pick rotation recipes, plan batches and slots, decide each weekday's payer use, run `check_week` until it passes, and call `submit_week`; on a missed slot or a moved container, replan without asking. Builds on the owner's existing private agent skills. (depends on: 3.3, 6.1) (complexity: standard) (gate: none)
- [ ] 7.2 Private ordering driver (a PR in the owner's separate private tooling repository, not this one): place approved order intents through the driver contract (list due, claim, report, uncertain) inside the configured limits, with confirm-each for lunch orders. Builds on the owner's existing private delivery-ordering tool. (depends on: 5.2, 5.3) (complexity: judgment) (gate: none)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": ["1.1", "1.2"], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["1.2", "2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": null, "noPr": null, "dependsOn": ["1.1", "2.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["1.3", "3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["3.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["1.2", "2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "4.3", "ticket": null, "noPr": null, "dependsOn": ["1.3", "3.1", "4.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": null, "noPr": null, "dependsOn": ["3.2", "4.1"], "complexity": "standard", "gate": "none" },
    { "task": "5.2", "ticket": null, "noPr": null, "dependsOn": ["3.2"], "complexity": "judgment", "gate": "none" },
    { "task": "5.3", "ticket": null, "noPr": null, "dependsOn": ["5.2"], "complexity": "judgment", "gate": "none" },
    { "task": "6.1", "ticket": null, "noPr": null, "dependsOn": ["1.1", "2.2", "3.1"], "complexity": "standard", "gate": "none" },
    { "task": "6.2", "ticket": null, "noPr": null, "dependsOn": ["1.3", "2.2", "3.1"], "complexity": "standard", "gate": "none" },
    { "task": "6.3", "ticket": null, "noPr": null, "dependsOn": ["4.1", "4.2", "6.2"], "complexity": "standard", "gate": "none" },
    { "task": "6.4", "ticket": null, "noPr": null, "dependsOn": ["2.3", "3.3", "4.3", "5.1", "5.3", "6.1"], "complexity": "standard", "gate": "none" },
    { "task": "7.1", "ticket": null, "noPr": null, "dependsOn": ["3.3", "6.1"], "complexity": "standard", "gate": "none" },
    { "task": "7.2", "ticket": null, "noPr": null, "dependsOn": ["5.2", "5.3"], "complexity": "judgment", "gate": "none" }
  ]
}
```
