## Context

Tare already has most of the pieces a weekly planner needs, built for one day at a time:

- Day templates, slots with kcal and protein shares, day types and per-day day type choices (`packages/engine/src/plan/`, migrations `0016_day_templates.sql` and `0021_planned_items.sql`). `set_day_type` already accepts any day. `plan_slot`, `read_day_plan` and `next_slot` work on today only, and `planned_item_action` eats or skips a planned meal-kit meal or food with a revision and a mutation id.
- Food creation with idempotent mutation ids, including `save_batch_food`, which sums 1 to 40 ingredients and divides by a weighed cooked weight (`packages/engine/src/foods/create.ts`).
- The pantry: a Grocy stock snapshot, explicit food bindings, durable consumption requests with uncertain and reconcile states (`pantry_requests`, whose `intake_id` is already nullable), Grocy recipe fulfillment with missing amounts and recipe nutrition links (`packages/engine/src/pantry/recipes.ts`), shopping minimums, and `pantry_suggestion_context`.
- Grocery intake: `propose_grocery`, `execute_grocery` and `record_grocery_order` read delivered orders into the pantry, with freeze plans for lines that go straight to the freezer.
- The questions queue with a registry of kinds (`packages/engine/src/questions/kinds.ts`), each with a Zod answer and an `apply` function, rendered per kind in `apps/web/src/questions.tsx`.
- The job runner on croner (`packages/engine/src/jobs.ts`), the daily target with kcal and protein (`packages/engine/src/target/`), meal-kit meals on hand, and restaurant items with `list_restaurant_picks`.

The tare-v1 design listed "a numerical pantry-aware meal solver" as a non-goal for version 1. The old solver tickets (MHA-131 to MHA-137, superseded) proposed an ingredient ontology, a recipe corpus, a linear-programming solver and a narrator model. The operator decided on Dec 12, 2026 that an agent plans and Tare checks, which removes the solver, the ontology and the narrator entirely.

The repository is public. Examples use made-up people and numbers, and nothing names a real delivery service, grocery store, meal-kit service or person.

## Goals / Non-Goals

**Goals:**

- An agent can build a full week (recipes, prep batches, containers in slots, orders per weekday) through operations, and Tare rejects any day that misses the person's targets.
- The person approves once a week through one question, and the Week page shows the whole plan.
- Batches are written as raw or dry inputs in household measures, so cooking needs no scale for cooked food.
- Containers are tracked from prep to eaten, frozen or discarded, and move automatically when plans change.
- Spending is bounded by configured limits and recorded approvals, and the ordering itself stays outside the repository.

**Non-Goals:**

- A solver, optimizer or recipe search in Tare. The agent chooses; Tare scales and checks.
- A delivery-service, grocery-store or meal-kit client in the repository, or any scraping.
- "Cook something now from the pantry" as a separate feature; `pantry_suggestion_context` already covers ad hoc ideas.
- Planning around an occasional late-work dinner.
- Weighing cooked food or per-container weights.
- A recipe editor screen; agents write recipes through operations and the person approves them as questions.

## Decisions

### Tare is the checker, not the solver

The week checker is a pure function in `packages/nutrition`: given each day's planned items with their nutrition and the person's limits, it returns per-day totals and a pass or a list of reasons (`protein_short`, `kcal_over`, `unknown_nutrition`, `empty_slot`). The engine gathers the inputs and calls it from `check_week`, `submit_week`, week approval and container moves. `check_week`, `submit_week` and approval also run the order checks from the order intents task, over the days the check scope rule covers (see Approval below); container moves run only the week checker. The order checks are `order_too_early` (a fresh line that would not keep until the prep day it feeds) and `lunch_order_missing` (a lunch day that is not free and has no lunch intent). One check result lists both kinds of reason. Alternatives considered: the superseded linear-programming solver (MHA-135), rejected because the agent already sees sales, the calendar and likes that a solver cannot encode, and a pure checker is easy to test exhaustively.

The limits are a protein floor and a kcal ceiling from the plan settings. When either is unset, it defaults to today's daily target: protein grams and the base kcal without the activity bonus, because a week planned ahead cannot know next week's activity. A day passes when its protein is at least the floor and its kcal is at most the ceiling. Meal-kit meals without known nutrition make the day fail as `unknown_nutrition`; the existing meal nutrition question resolves them.

### A plan week reuses planned items

A plan week is the seven days starting on the configured prep weekday (Sunday by default). It has a state (`draft`, `submitted`, `approved`, `changes_requested`); a week whose last day has ended is closed. It has two counters: a planning revision that advances on every agent planning write (planned items placed through `plan_slot`, day settings, batches, order intents) and an order revision that advances only when an agent adds or changes an order intent, or changes an approved week's lunch or toss-up day payer or window. Container moves, sweep moves, meal actions, intake logging, cancellations and driver reports advance neither. `plan_batch` and `plan_slot` with a `day` carry the planning revision; `plan_slot` without a `day` keeps today's inputs and needs none, but still advances the planning revision of a week containing today. Each day has one row with its `free` flag, its budget use and, for a lunch or toss-up day, its payer and window. Day types stay in `day_type_choices`, the only record of a day's type; `set_day_type` keeps accepting any day, and on a day inside a week it advances that week's planning revision. The week's meals are ordinary `planned_items` rows on those days, so today's plan view, slot budgets and meal actions keep working when the week reaches each day. `plan_slot`, `read_day_plan` and `read_plan` gain an optional `day`: today, or any later day inside a week that is not closed, in any state; a future day uses that day's day type through the existing `selectedTemplate`.

On the approval day the week ending today and next week's draft are both open, so `check_week`, `submit_week`, `read_week_context` and the Week page take an explicit week start. Without one they use the next week when it exists, otherwise the week containing today.

A free day is not checked and has no planned meals required, for a planned social meal or a day off; the plan settings cap free days per week (default 1), matching "hit targets 6 to 7 days a week". Alternative considered: a separate week-items table, rejected because it would duplicate planned items and need a copy step each morning.

### Recipes are inputs, and scaling rounds to measures

A rotation recipe belongs to one person and one slot kind (lunch, dinner or snack, named by the template slot it fills). Each input is an owned or source food with an amount in raw grams (the food needs a weight-based serving) or in servings of the food's household measure, and an optional note ("in the rice cooker"). For example, a food labeled per 1/4 cup dry (45 g) written as 4 servings displays as "1 cup dry". The input totals reuse the ingredient math inside `save_batch_food`, extracted so both callers share it; the cooked-weight step is not used.

`plan_batch` scales a recipe for N containers so each container's kcal is as close as it can get to the slot's kcal share without passing it, then rounds every input to a step (a quarter of the household serving, or 5 g for gram inputs) and recomputes nutrition from the rounded inputs. `plan_batch` accepts only approved recipes. In one `writeTransaction` with its own mutation-id receipt, it inserts one per-container food through `insertOwnedFood` (serving size 1, serving unit "container", nutrition equal to the batch total divided by N, provenance from its inputs), the batch row with its rounded inputs and each input's serving amount, and the container rows. `saveFoodOnce` opens its own transaction, so it cannot share this one. The stored inputs are the cooking list and the consumption amounts, so a later recipe revision does not change a planned batch. `save_pantry_binding` rejects a per-container food. Alternative considered: `save_batch_food` with a weighed cooked total, rejected by decision 11 (nobody weighs cooked food). Equal containers are an assumption the person accepts by portioning evenly.

A rotation recipe may link to a Grocy recipe id so `pantry_suggestion_context` and the shopping list report missing amounts; the link is optional and uses the existing recipe nutrition link only for availability, never for the batch's nutrition.

### Drafts, approval and graduation as question kinds

Seven new kinds join the registry: `recipe_draft` (Approve, or Change with a note), `recipe_joined` (Keep or Drop), `approve_week` (Approve, or Change with a note), `freeze_container` (Frozen), `order_lunch_today` (Yes or No), `confirm_order` (Yes or No) and `order_over_limit` (Approve once or Skip). Each has answer controls on the Questions screen. A Change answer stores the note on the recipe or week, where the agent reads it from the week context; the agent revises, which advances the revision and supersedes the open question. Graduation: once the last five recipe drafts (setting, default 5) were each approved unchanged on their first question, a newly saved recipe joins the rotation as approved and raises `recipe_joined` instead of `recipe_draft`. Any Change answer resets the count.

### Approval covers spending, not placement

Approving a week records an approval with a content hash of the week's order intents (lines, payers, caps and days, plus each toss-up day's possible lunch), the order revision, the planning revision and the limits it checked against. It requires every judged day to pass the week checker and the order checks under one check scope rule, stated once in the week-approval spec: every check (`check_week`, submit, initial approval, re-approval) judges only the days from today onward that are not free. Days before today are frozen and never fail a later approval, so an off-plan Monday cannot block re-approving the week on Wednesday. On today, a slot whose window has ended counts its logged intake; eaten items count their planned nutrition and skipped items count nothing. Approval is a shared write path: one transaction checks the revisions, records the approval, marks each covered intent approved and moves the week to `approved`, with an idempotent mutation id.

A submitted week is approved against both revisions: an agent planning write to a submitted week moves it back to `draft` and supersedes its question. After a Change answer the week is `changes_requested` and stays writable, so the agent applies the note and submits again. An approved week is re-approved against the order revision only. After approval, moving containers, swapping a meal-kit dinner, cancelling an order, answering the toss-up lunch question, driver reports or replanning meals never needs re-approval and never supersedes an `approve_week` question. Adding or changing an order intent, or changing a lunch or toss-up day's payer or window, does: the intent write leaves the week `approved`, marks that intent unapproved and raises an `approve_week` question for it, and the driver never sees it until that question is answered Approve. Untouched intents stay approved. This follows decision 13: re-approve only when a new order is needed.

### Containers and the off-plan move

`plan_batch` writes a batch row (recipe, revision, scale, rounded inputs, container count, per-container food, planned prep day) and one row per container. A container is planned by placing its food in a slot, and the container row records that planned item. Placement on a day after the planned prep day plus the keep setting is rejected. When `plan_slot` replaces a container's food in an existing planned item, the container is unlinked in the same transaction, because `updatePlannedItem` keeps the item id. Container states are `planned_prep`, `fridge`, `frozen`, `eaten` and `discarded`.

`mark_batch_prepped` moves the batch's containers to `fridge`, sets spoil-by to the prep day plus the keep setting (default 4 days), and schedules consumption for every input that has a pantry binding. Consumption reuses `pantry_requests` with a `prep_batch_id` source in place of an intake and a client id derived from the batch and input position, so a replay cannot create a second request; dispatch, uncertain results and reconciliation work unchanged. A gram input's amount is converted to servings through the food's weight serving before the binding's amount per serving applies. The per-container food cannot be bound, so eating a container consumes nothing a second time.

`planned_item_action` on a container's planned item marks the container `eaten` in the same transaction. When the person skips the item, or the slot's window ends with the item still planned and other intake logged in that slot, the container stays in the fridge and becomes unplaced. A slot that ended with nothing logged keeps its item, because the person may log late. A sweep job (every 15 minutes and at the end of the person's day) finds unplaced fridge containers and moves each to the earliest later slot of the same kind, on or before its spoil-by day, where the day still passes the checker. A slot holding a meal-kit dinner or a lunch-order day's lunch can be bumped (the meal stays on hand; the lunch intent is cancelled if not yet placed); a slot holding another container cannot. If nothing fits in time, Tare raises a freeze notice that evening ("Freeze 1 container of a made-up chili tonight"), and answering Frozen moves it to `frozen` and clears spoil-by. An agent can also move, freeze or discard a container through the same operations; the sweep prefers moving over asking, per decision 13.

### Payers, budget days and orders

Payers are named entries in the plan settings: an amount per day, allowed weekdays, spending windows, the delivery label (`work` or `home`), and the channels the payer can buy from (`groceries`, `lunch`). The work budget is one payer (for example $25, Monday to Friday, use it or lose it, delivered to work); the person's own card is another for groceries. Tare stores labels, never addresses or card details. Keeping the payer a configured entry rather than a fixed enum is what lets the open question below resolve without a schema change.

Each weekday records its budget use: `groceries`, `lunch`, `toss_up` or `none`, and a lunch or toss-up day also records its payer and window, because settings can hold more than one lunch-channel payer on a weekday. On a lunch day, the checker counts the lunch slot at its share of the day's limits, and the order checks fail the day as `lunch_order_missing` without a lunch intent. On a toss-up day, the plan holds a prepped or pantry lunch and the day must pass both with that lunch and with an order at the slot's share. A job raises "Order lunch today? It fits the plan." when the toss-up day's stored lunch window opens. Yes creates an `approved` lunch intent with the day's stored payer and window, covered by the stored toss-up approval, and leaves the prepped container unplaced for the sweep; No closes it, and the question is superseded when that window closes.

Order intents carry the day, purpose, payer, window, delivery label, estimated total, and lines with a freshness class: `staple`, `frozen` or `fresh` with an expected keep in days. Settled with the operator: Saturday's approval covers the coming week's meals plus its weekday grocery orders, which stock the next prep, and the agent plans one week at a time. So a grocery intent belongs to the week that contains its order day, every line feeds the first prep day after that order day (the start of the following week), and a later change to those intents goes through re-approval. The order checks reject a fresh line whose order day plus its keep falls before the prep day it feeds (`order_too_early`), unless the line is marked to freeze on arrival. Delivered orders still enter the pantry through the existing `record_grocery_order` flow.

An intent's states and every move between them live in one transition table, the order intent lifecycle in `specs/meal-plan-orders/spec.md` (state, event, actor, guard, next state, question raised, order revision). The table is the only description of the lifecycle; this design and the tasks refer to it rather than restating it. Its shape: `unapproved` until approval, `approved` while it needs a cart, `awaiting_confirm` while a question is open, `claimable`, `placing`, and the terminal `placed`, `failed` and `cancelled`, with `uncertain` for a checkout that never reported. Every state has a path to a terminal state, and each intent uses only its own window: a failure inside the window returns it to `approved` for a new cart, and the window's close cancels it, or makes it `uncertain` if it is `placing`.

### The driver contract

A private driver outside the repository places orders. Tare exposes four agent-callable operations: list due orders, report a cart, claim an order, and report its result. The due list holds approved intents inside their window whose payer allows today, each marked `needs_cart` (state `approved`) or `claimable`. Reporting a cart stores the exact cart without entering `placing`. A cart's out-of-pocket amount is its total minus the payer's remaining budget for the day, where the remaining budget already subtracts `placing`, `uncertain` and `placed` intents, so two small estimates cannot become two full carts. A cart is within limits when its out-of-pocket amount does not exceed the overage cap (example $4); a cart that exceeds it raises a one-time ask with the driver's reason ("a great deal"). Approve once records that cart's out-of-pocket amount as its allowance, so the same unchanged cart is claimable without asking again unless other spending has since raised its out-of-pocket amount. A grocery cart within limits is claimable straight away only when `auto_order` is on; otherwise, and always for lunch, Tare raises a confirm question and only a Yes makes it claimable. The budget is checked at the cart report, at confirmation and at claim. Claiming moves an intent to `placing` with a mutation id; a placing intent is never handed out again, and one still placing after its window becomes `uncertain` for the person to resolve, the same rule as pantry consumption. The lifecycle table gives each of these moves exactly. Alternative considered: Tare placing orders through a vendor client, rejected because the repository is public and ships no delivery-service code (the restaurant-items change set the same pattern).

`auto_order` defaults to off. The operator records a spending ruling outside the repository before turning it on; the spec defines only the limits and the approval record.

### One read for the agent

`read_week_context` takes an optional week start and returns, in one call, what the agent needs to build or repair a week: plan settings and limits, the week and its change note, each day's day type and calendar choice, slot shares, rotation recipes with per-container nutrition, open batches and containers, meals on hand, `pantry_suggestion_context`, the shopping list below minimums, payers and budget days, and a short restaurant picks list. It composes existing reads rather than querying tables directly. `refresh_shopping_list` writes below-minimum products into Grocy's shopping list before reading it, so the context uses a read-only path in `pantry/shopping.ts` that reads the list without `addMissingProducts` and adds below-minimum products from the stock snapshot. `read_week_context` and `mark_batch_prepped` return pantry data, so both join the guarded lists in `pantry/egress.ts`.

## Risks / Trade-offs

- [Equal containers are an assumption] → The person portions by eye; per-container nutrition is the batch divided by N. Logging "ate 3/4" still works through the meal action.
- [Label nutrition for dry or raw inputs differs from cooked reality] → Nutrition comes from the inputs' labels, which is the most honest basis available without weighing cooked food.
- [A placing order can be lost between the driver and the vendor] → Never re-hand a placing intent; surface it as uncertain for the person, as pantry consumption does.
- [Moves can cascade across the week] → The sweep moves one container at a time to the earliest fitting slot and never bumps another container, so each move is local and checked.
- [Default limits from the daily target change when the target recomputes] → Approval records the limits it checked against; later recomputes do not reopen an approved week.
- [Toss-up days double the checker work] → Both variants are summed from the same planned items; the cost is negligible at seven days.

## Migration Plan

All migrations are additive except adding the batch source to consumption requests and the container link on planned items, which may need a `-- tare:rebuild` migration if a CHECK changes. Regenerate TypeSQL output and test every query against a migrated database. With no plan settings saved, every existing operation behaves as today: `plan_slot` without `day` plans today, and no job raises a question. Rolling back the engine leaves the new tables unused.

## Open Questions

- Whether the work budget can pay at a grocery store is about 95 percent likely and will be tested on a weekday. The payer is a configured entry with a channel list, so the answer changes settings, not code.
- The spending ruling for auto-ordering is the operator's to record outside the repository; until then the driver places only orders the person confirms one by one.
