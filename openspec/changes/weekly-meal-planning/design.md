## Context

Tare already has most of the pieces a weekly planner needs, built for one day at a time:

- Day templates, slots with kcal and protein shares, day types and per-day day type choices (`packages/engine/src/plan/`, migrations `0016_day_templates.sql` and `0021_planned_items.sql`). `set_day_type` already accepts any day. `plan_slot`, `read_day_plan` and `next_slot` work on today only, and `planned_item_action` eats or skips a planned meal-kit meal or food with a revision and a mutation id.
- Food creation with idempotent mutation ids, including `save_batch_food`, which sums 1 to 40 ingredients and divides by a weighed cooked weight (`packages/engine/src/foods/create.ts`).
- The pantry: a Grocy stock snapshot, explicit food bindings, durable consumption requests with uncertain and reconcile states (`pantry_requests`, whose `intake_id` is already nullable), Grocy recipe fulfillment with missing amounts and recipe nutrition links (`packages/engine/src/pantry/recipes.ts`), shopping minimums, and `pantry_suggestion_context`.
- Grocery intake: `propose_grocery`, `execute_grocery` and `record_grocery_order` read delivered orders into the pantry, with freeze plans for lines that go straight to the freezer.
- The questions queue with a registry of kinds (`packages/engine/src/questions/kinds.ts`), each with a Zod answer and an `apply` function, rendered per kind in `apps/web/src/questions.tsx`.
- The job runner on croner (`packages/engine/src/jobs.ts`), the daily target with kcal and protein (`packages/engine/src/target/`), meal-kit meals on hand, and restaurant items with `list_restaurant_picks`.

The tare-v1 design listed "a numerical pantry-aware meal solver" as a non-goal for version 1. The old solver tickets (MHA-131, MHA-132, MHA-134, MHA-135, MHA-136 and MHA-137, superseded) proposed an ingredient ontology, a recipe corpus, a linear-programming solver and a narrator model. The operator decided on Dec 12, 2026 that an agent plans and Tare checks, which removes the solver, the ontology and the narrator entirely.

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

The week checker is a pure function in `packages/nutrition`: given each day's planned items with their nutrition and the person's limits, it returns per-day totals and a pass or a list of reasons (`protein_short`, `kcal_over`, `unknown_nutrition`, `empty_slot`). The engine gathers the inputs and calls it from `check_week`, `submit_week` and the sweep. `check_week` and `submit_week` also run the order checks from the order intents task, over what the check scope rule in the week-approval spec covers; the sweep uses only the week checker, to decide whether a slot fits a moved container, and approval runs neither. The order checks are `order_too_early` (a fresh line that would not keep until the prep day it feeds) and `lunch_order_missing` (a lunch day that is not free and has no lunch intent that is not cancelled). One check result lists both kinds of reason. Alternatives considered: the superseded linear-programming solver (MHA-135), rejected because the agent already sees sales, the calendar and likes that a solver cannot encode, and a pure checker is easy to test exhaustively.

The limits are a protein floor and a kcal ceiling from the plan settings. When either is unset, it defaults to today's daily target: protein grams and the base kcal without the activity bonus, because a week planned ahead cannot know next week's activity. A day passes when its protein is at least the floor and its kcal is at most the ceiling. Meal-kit meals without known nutrition make the day fail as `unknown_nutrition`; the existing meal nutrition question resolves them.

### A plan week reuses planned items

A plan week is the seven days starting on the configured prep weekday (Sunday by default). It has a state (`draft`, `submitted`, `approved`, `changes_requested`); a week whose last day has ended is closed. It has one revision that advances on every agent planning write (planned items placed through `plan_slot`, day settings, batches, order intents). Container moves, sweep moves, meal actions, intake logging, driver reports and cancellations other than an agent cancel do not advance it. `plan_batch` and `plan_slot` with a `day` carry the revision; `plan_slot` without a `day` keeps today's inputs and needs none, but still advances the revision of a week containing today. Each day has one row with its `free` flag, its budget use and, for a lunch or toss-up day, its payer, window and estimated lunch total. Day types stay in `day_type_choices`, the only record of a day's type; `set_day_type` keeps accepting any day, and on a day inside a week it advances that week's revision. The week's meals are ordinary `planned_items` rows on those days, so today's plan view, slot budgets and meal actions keep working when the week reaches each day. `plan_slot`, `read_day_plan` and `read_plan` gain an optional `day`: today, or any later day inside a week that is not closed, in any state; a future day uses that day's day type through the existing `selectedTemplate`.

On the approval day the week ending today and next week's draft are both open, so `check_week`, `submit_week`, `read_week_context` and the Week page take an explicit week start. Without one they use the next week when it exists, otherwise the week containing today.

A free day is not checked and has no planned meals required, for a planned social meal or a day off; the plan settings cap free days per week (default 1), matching "hit targets 6 to 7 days a week". Alternative considered: a separate week-items table, rejected because it would duplicate planned items and need a copy step each morning.

### Recipes are inputs, and scaling rounds to measures

A rotation recipe belongs to one person and one slot kind (lunch, dinner or snack, named by the template slot it fills). Each input is an owned or source food with an amount in raw grams (the food needs a weight-based serving) or in servings of the food's household measure, and an optional note ("in the rice cooker"). For example, a food labeled per 1/4 cup dry (45 g) written as 4 servings displays as "1 cup dry". The input totals reuse the ingredient math inside `save_batch_food`, extracted so both callers share it; the cooked-weight step is not used.

`plan_batch` scales a recipe for N containers so each container's kcal is as close as it can get to the slot's kcal share without passing it, then rounds every input to a step (a quarter serving but never finer than a quarter of the label's unit, or 5 g for gram inputs) and recomputes nutrition from the rounded inputs. `plan_batch` accepts only approved recipes. In one `writeTransaction` with its own mutation-id receipt, it inserts one per-container food through `insertOwnedFood` (serving size 1, serving unit "container", nutrition equal to the batch total divided by N, provenance from its inputs), the batch row with its rounded inputs and each input's serving amount, and the container rows. `saveFoodOnce` opens its own transaction, so it cannot share this one. The stored inputs are the cooking list and the consumption amounts, so a later recipe revision does not change a planned batch. `save_pantry_binding` rejects a per-container food. Alternative considered: `save_batch_food` with a weighed cooked total, rejected because nobody weighs cooked food. Equal containers are an assumption the person accepts by portioning evenly.

A rotation recipe may link to a Grocy recipe id so `pantry_suggestion_context` and the shopping list report missing amounts; the link is optional and uses the existing recipe nutrition link only for availability, never for the batch's nutrition.

### Drafts, approval and graduation as question kinds

Eight new kinds join the registry: `recipe_draft` (Approve, or Change with a note), `recipe_joined` (Keep or Drop), `approve_week` (Approve, or Change with a note), `freeze_container` (Frozen), `order_lunch_today` (Yes or No), `confirm_order` (Yes or No), `order_over_limit` (Approve once or Skip) and `order_uncertain` (Placed, Not placed or Abandoned). Each has answer controls on the Questions screen. A Change answer stores the note on the recipe or week, where the agent reads it from the week context; the agent revises, which advances the revision and supersedes the open question. Graduation: once the last five recipe drafts (setting, default 5) were each approved unchanged on their first question, a newly saved recipe joins the rotation as approved and raises `recipe_joined` instead of `recipe_draft`. Any Change answer resets the count.

### Approve once; later orders confirm themselves

The person approves a week once, on the approval day. `submit_week` runs the week checker and the order checks under the check scope rule, stated once in the week-approval spec, which says which days and orders each check judges, and raises the "Approve this week?" question. Approving records the approved revision, the limits the submit checked against, the time and the order intents it covers, moves those intents from `unapproved` to `approved`, and moves the week to `approved`, in one transaction with an idempotent mutation id. It does not run the checks again: an agent planning write to a submitted week moves it back to `draft` and supersedes its question, so a submitted week is always the week that was checked. After a Change answer the week is `changes_requested` and stays writable, so the agent applies the note and submits again.

After approval nothing re-opens week approval. Container moves, meal replanning, logging, cancellations, toss-up answers, driver reports and prep need no approval. Meal changes after approval are unchecked by design; the agent runs `check_week` after it replans. An order the agent adds or changes after approval, or a lunch intent whose day's payer, window or estimated total changes, goes through its own confirmation question (`confirm_order`, or `order_over_limit` when over the limit) before the driver can claim it, as the order intent lifecycle says. The operator's rule that a plan change needs re-approval only when a new order is needed now means that order gets its own confirmation.

Decision (Dec 12): the operator dropped re-approval of an approved week. While every order is confirmed one by one, re-approval added no protection, and tying spending approval to re-running the meal checker on a week already being eaten was the source of six blocking review gaps.

### Containers and the off-plan move

`plan_batch` writes a batch row (recipe, revision, scale, rounded inputs, container count, per-container food, planned prep day) and one row per container. A container is planned by placing its food in a slot, and the container row records that planned item. Placement on a day after the container's spoil-by day is rejected, using its stored spoil-by once it is in the fridge and the planned prep day plus the keep setting before that. When `plan_slot` replaces a container's food in an existing planned item, the container is unlinked in the same transaction, because `updatePlannedItem` keeps the item id. Container states are `planned_prep`, `fridge`, `frozen`, `eaten` and `discarded`.

`mark_batch_prepped` moves the batch's containers to `fridge`, sets spoil-by to the prep day plus the keep setting (default 4 days), and schedules consumption for every input that has a pantry binding. Consumption reuses `pantry_requests` with a `prep_batch_id` source in place of an intake and a client id derived from the batch and input position, so a replay cannot create a second request; dispatch, uncertain results and reconciliation work unchanged. A gram input's amount is converted to servings through the food's weight serving before the binding's amount per serving applies. The per-container food cannot be bound, so eating a container consumes nothing a second time.

`planned_item_action` on a container's planned item marks the container `eaten` in the same transaction. When the person skips the item, or the slot's window ends with the item still planned and other intake logged in that slot, the container stays in the fridge and becomes unplaced. When the batch's own food is logged in that slot outside a meal action, the item and the container are marked eaten; each entry credits one container, found by one pass over the day's open fridge containers (stored slot first, then eaten-at time), and the container keeps the entry's client id so later edits cannot credit a second one. A slot that ended with nothing logged keeps its item through its day, because the person may log late; on a past day the item stays planned and its container counts as unplaced until a move succeeds. A sweep job (every 15 minutes; every person's day boundary falls on a tick) judges ended slots first, then finds unplaced fridge containers (no planned item, or a planned item that is no longer live) and moves each to the earliest later slot of the same kind, on or before its spoil-by day, where the day still passes the checker; it skips a slot the person skipped or that holds intake, repeats until a pass moves nothing, and waits while today's calendar answer is pending. A slot holding a meal-kit dinner can be bumped (the meal stays on hand), and a container placed in a lunch-order day's lunch sets that day's budget use to `none` and cancels the live lunch intent through the cancel row, unless an intent that day is placed, placing or uncertain or the day's lunch question was answered Yes; a slot holding ordinary food or another container cannot be bumped, and a free day is never a target. If nothing fits in time, Tare raises a freeze notice that evening ("Freeze 1 container of a made-up chili tonight"), and answering Frozen moves it to `frozen` and clears spoil-by. An agent can also move, freeze or discard a container through the same operations; the sweep prefers moving over asking, because the operator wants the agent to replan rather than ask when plans change.

### Payers, budget days and orders

Payers are named entries in the plan settings: an amount per day, allowed weekdays, spending windows, the delivery label (`work` or `home`), and the channels the payer can buy from (`groceries`, `lunch`). The work budget is one payer (for example $25, Monday to Friday, use it or lose it, delivered to work); the person's own card is another for groceries. Tare stores labels, never addresses or card details. Keeping the payer a configured entry rather than a fixed enum is what lets the open question below resolve without a schema change.

Each weekday records its budget use: `groceries`, `lunch`, `toss_up` or `none`, and a lunch or toss-up day also records its payer, window and estimated lunch total, because settings can hold more than one lunch-channel payer on a weekday. On a lunch day, the checker counts the ordered lunch's nutrition when the cart names a restaurant item with known nutrition, and otherwise the slot's share of the day's limits with a `lunch_estimated` note, and the day can fail `lunch_order_missing` as the order checks define it. On a toss-up day, the plan holds a prepped or pantry lunch and the day must pass both with that lunch and with an order at the slot's share. A job raises "Order lunch today? It fits the plan." when the toss-up day's stored lunch window opens in an approved week. Yes follows the lifecycle's toss-up Yes row and leaves the prepped container unplaced for the sweep; No closes it, and the question is superseded when that window closes or the day changes.

Order intents carry the day, purpose, payer, window, delivery label, estimated total, and lines with a freshness class: `staple`, `frozen` or `fresh` with an expected keep in days. Settled with the operator: Saturday's approval covers the coming week's meals plus its weekday grocery orders, which stock the next prep, and the agent plans one week at a time. So a grocery intent belongs to the week that contains its order day, every line feeds the first prep day after that order day (the start of the following week), and an intent added or changed after approval goes through its own confirmation. The order checks reject a fresh line whose order day plus its keep falls before the prep day it feeds (`order_too_early`), unless the line is marked to freeze on arrival. Delivered orders still enter the pantry through the existing `record_grocery_order` flow.

An intent's states and every move between them live in one transition table, the order intent lifecycle in `specs/meal-plan-orders/spec.md` (state, event, actor, guard, next state, question raised). The table is the only description of the lifecycle; this design and the tasks refer to it rather than restating it. Its shape: `unapproved` until the week is approved, `approved` while it needs a cart, `awaiting_confirm` while a question is open, `claimable`, `placing`, and the terminal `placed`, `failed` and `cancelled`, with `uncertain` for a checkout that never reported. Every state has a path to a terminal state, and each intent uses only its own window: a failure inside the window returns it to `approved` for a new cart, and the window's close cancels it, or makes it `uncertain` if it is `placing`.

### The driver contract

A private driver outside the repository places orders. Tare exposes four agent-callable operations: list due orders, report a cart, claim an order, and report its result. Every move these operations make, the out-of-pocket rule that limits spending against the overage cap (example $4), and the one-time ask for a great deal are defined once, in the order intent lifecycle table and the remaining budget requirement of `specs/meal-plan-orders/spec.md`. A placing intent is never handed out again, and an unreported one goes to the person to resolve, the same rule as pantry consumption. Alternative considered: Tare placing orders through a vendor client, rejected because the repository is public and ships no delivery-service code (the restaurant-items change set the same pattern).

`auto_order` defaults to off. The operator records a spending ruling outside the repository before turning it on; the spec defines only the limits and the approval record.

### One read for the agent

`read_week_context` takes an optional week start and returns, in one call, what the agent needs to build or repair a week: plan settings and limits, the week and its change note, each day's day type and calendar choice, slot shares, rotation recipes with per-container nutrition, open batches and containers, meals on hand, `pantry_suggestion_context`, the shopping list below minimums, payers and budget days, and a short restaurant picks list. It composes existing reads rather than querying tables directly. `refresh_shopping_list` writes below-minimum products into Grocy's shopping list before reading it, so the context uses a read-only path in `pantry/shopping.ts` that reads the list without `addMissingProducts` and adds below-minimum products from the stock snapshot. `read_week_context` and `mark_batch_prepped` return pantry data, so both join the guarded lists in `pantry/egress.ts`.

## Risks / Trade-offs

- [Equal containers are an assumption] → The person portions by eye; per-container nutrition is the batch divided by N. Logging "ate 3/4" still works through the meal action.
- [Label nutrition for dry or raw inputs differs from cooked reality] → Nutrition comes from the inputs' labels, which is the most honest basis available without weighing cooked food.
- [A placing order can be lost between the driver and the vendor] → Never re-hand a placing intent; surface it as uncertain for the person, as pantry consumption does.
- [Moves can cascade across the week] → The sweep moves one container at a time to the earliest fitting slot, checks the day after each move, and never bumps another container. After a move it starts again from the earliest-spoiling container, since a move can make an earlier failure fit; it ends when a full pass moves nothing.
- [Default limits from the daily target change when the target recomputes] → Approval records the limits it checked against; later recomputes do not reopen an approved week.
- [Toss-up days double the checker work] → Both variants are summed from the same planned items; the cost is negligible at seven days.

## Migration Plan

All migrations are additive except adding the batch source to consumption requests and the planned item link on prep containers, which may need a `-- tare:rebuild` migration if a CHECK changes. Regenerate TypeSQL output and test every query against a migrated database. With no plan settings saved, every existing operation behaves as today: `plan_slot` without `day` plans today, and no job raises a question. Rolling back the engine leaves the new tables unused. The container sweep adds one nullable column, `prep_containers.eaten_entry_client_id`, written only when the sweep marks a container eaten.

## Open Questions

- Whether the work budget can pay at a grocery store is about 95 percent likely and will be tested on a weekday. The payer is a configured entry with a channel list, so the answer changes settings, not code.
- The spending ruling for auto-ordering is the operator's to record outside the repository; until then the driver places only orders the person confirms one by one.
