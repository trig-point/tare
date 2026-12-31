# Meal planning

Tare plans a week as a checker, not a solver. An agent builds the week through operations. Tare scales batches, adds up each day against the person's limits and says what fails. The person approves the week once.

This page walks through an example week, then describes each part. The ordering driver contract follows. Every name, date and amount here is made up.

## The weekly flow

Alex's prep weekday is Sunday. Alex's limits are at least 150 g protein and at most 2,100 kcal a day, with one free day a week. Alex has two payers. "Work" has a $25 a day budget for lunch delivered to the office (see the open question under Payers and budget days). "Home card" has no daily cap and buys groceries.

1. **Saturday, Jan 3.** The agent calls `start_week`. Without a `start` it begins on the next prep day, so this makes a draft week for Sunday, Jan 4 through Saturday, Jan 10, at revision 1. Calling it again returns the same week.
2. The agent calls `read_week_context` with the new week's `start_day` as `week_start` and gets everything it needs in one response (see The build loop).
3. It saves a draft recipe, "Chicken and rice", with `save_recipe`. Tare raises `recipe_draft`, "Approve Chicken and rice?". Alex answers Approve on the Questions screen.
4. It sets each day with `set_plan_day`: Monday is a `lunch` day paid by Work, Friday is a `groceries` day, Saturday is free.
5. It calls `plan_batch` for 3 containers of Chicken and rice, then places one container in each of Tuesday, Wednesday and Thursday lunch with `plan_slot`. It fills the other slots the same way.
6. It writes the orders with `add_order_intent`: a lunch intent for Monday and a grocery intent for Friday.
7. It calls `check_week` and fixes what fails (for example `protein_short` on Thursday) until `pass` is true.
8. It calls `submit_week` with the week's revision and checks `submitted`. A failing week returns `submitted: false` with the check result and raises no question. On a pass, Tare raises `approve_week`, "Approve this week?". Alex answers Approve, or Change with a note. Approve moves the week to `approved` and its intents to `approved`. Change moves it to `changes_requested`, and the agent reads the note from the week context, revises and submits again.
9. **Sunday, Jan 4.** Alex gets the groceries and taps Got the groceries on Week. After cooking, Alex taps Mark prepped. The three containers go to the fridge with a spoil-by of Thursday, Jan 8, and Tare asks Grocy to consume the ingredients with a pantry binding.
10. **During the week.** Meal actions mark containers eaten. When Alex eats something else, the container sweep moves the container or asks Alex to freeze it (see The off-plan rule). The ordering driver handles the orders (see The ordering driver).

These writes take the week's revision: `set_plan_day`, `add_order_intent`, `change_order_intent` and `cancel_order_intent` as `revision`, and `plan_batch` and `plan_slot` (with a `day`) as `week_revision`. Each returns the new revision: `set_plan_day` as `week.revision`, `plan_batch` and `plan_slot` as `week_revision`, and the order writes as `revision`. A stale revision is rejected with `stale_revision`. `set_day_type` takes no revision but advances the revision of a week that holds the day; `plan_slot` without a `day` does the same for a week that contains today. A planning write that changes the week's revision sends a `submitted` week back to `draft` and closes its approval question without raising a new one, so the agent submits the week again. Once a week is `approved`, changes do not require a second approval. After replanning an approved week, the agent runs `check_week` itself. A new or changed order in an approved week gets its own confirmation question when the driver reports its cart.

## Plan settings

`read_plan_settings` returns the settings and the effective limits. `save_plan_settings` changes them; omitted fields keep their values, and `null` clears a limit. A value out of range is rejected with `setting_out_of_range`, except `overage_cap_cents`, which gets `invalid_amount`.

| Setting | Default | Range or note |
| --- | --- | --- |
| `protein_floor_g` | Today's protein target | Above 0, at most 10,000 |
| `kcal_ceiling` | Today's base kcal target, without the activity bonus | Above 0, at most 10,000 |
| `prep_weekday` | `sunday` | A change applies after every open week has ended; until then `pending_prep_weekday` shows it |
| `keep_days` | 4 | 1 to 7 days cooked food keeps |
| `free_days_per_week` | 1 | 0 to 7; `set_plan_day` rejects an extra free day with `too_many_free_days` |
| `graduation_count` | 5 | 1 to 20 |
| `overage_cap_cents` | 0 | Whole cents, 0 to 1,000,000. How far over a day's budget an order may go out of pocket |
| `tip_ranges` | $4 up to 2 miles, $5 up to 4, $6 farther | One to six ranges of `up_to_miles` and `tip_cents`. Limits are above 0, at most 100 and strictly rising; only the last is `null`. A tip is whole cents, 0 to 1,000,000. A save replaces the whole list |
| `weather_extra_cents` | 0 | Whole cents, 0 to 1,000,000: the bad-weather extra the driver adds to the tip. 0 turns it off |
| `auto_order` | Off | Only the person's browser can change it, with `set_auto_order`. Every cart still asks the person |
| `payers` | None | See Payers and budget days |

A free day's nutrition is not checked, but a fresh grocery line ordered on a free day can still fail `order_too_early`. A week is planned on the base kcal target, since next week's activity is not known yet.

## The build loop

`read_week_context` takes an optional `week_start`. Without one it reads next week when that week exists, otherwise the week containing today. It writes no plan data and nothing to Grocy. It returns:

- `today`, `settings`, `limits` and `payers`.
- `week`: the state, revision, change note and the seven days with their free flag, budget use and lunch details. `submitted_revision` is the revision the week was last submitted at, or `null` if it never was.
- `day_plans`: each day's template, slots with their shares and budgets, and planned items. To replace a filled slot, copy the item's `id` and `revision` into `plan_slot` as `item_id` and `revision`. This includes proposals for food to buy or cook. A day before today reads `plan: null`.
- `recipes`, with per-container nutrition and any change note.
- `batches`, with stored inputs in household measures and each container's state, revision and planned item.
- `order_intents` for the week.
- `placed_grocery_orders` from the seven days before prep, with the placed cart's items and a `has_unmatched_lines` flag.
- `meals_on_hand`.
- `pantry`, `shopping` and `restaurant_picks`.

The last three fields are either `{ "status": "available", "data": ... }` or `{ "status": "unavailable", "reason": ... }`. An install with no pantry connection reads `unavailable`, never empty. A day's type is the one chosen with `set_day_type`, else a matching calendar answer, else the default day type. A day with none of these has no plan.

Build the week in this order:

1. Call `start_week`, then read the context with the returned `start_day` as `week_start`. Later calls name the week with `start` for `start_week`; with `week_start` for `read_week_context`, `check_week`, `submit_week`, `read_order_intents` and `plan_batch`; and with a `day` inside the week for `plan_slot`, `set_plan_day`, `set_day_type` and `add_order_intent`.
2. Save recipes that are missing and wait for the person to approve them.
3. Set each day: `set_plan_day` for free days and budget use, `set_day_type` where the day needs a different template.
4. Plan batches with `plan_batch`, then place their containers and fill every other slot with `plan_slot` and a `day`.
5. For each batch whose `step` is `planned`, check `placed_grocery_orders` from `read_week_context`. Compare the placed cart's items and known stock with the batch's inputs. If they cover the batch and the cart has no unmatched lines, call `mark_batch_bought` with its `order_intent_id`. The same order can cover several batches. Otherwise, leave confirmation to the person on Week.
6. Check which staples are low (see The Saturday low-staples check), then write order intents with `add_order_intent`.
7. Call `check_week` and repeat steps 3 to 6 until it passes.
8. Call `submit_week` and check that `submitted` is true.

`check_week` judges each non-free day from today on. It returns each day's totals and reasons: `protein_short`, `kcal_over`, `unknown_nutrition` and `empty_slot`. A lunch day with no lunch intent also fails with `lunch_order_missing`. The `orders` list names each fresh grocery line that would spoil before the prep day it feeds (`order_too_early`). `pass` is true when no day fails and `orders` is empty. Days before today read `not_judged`. A lunch day counts its lunch at the ordered item's known nutrition, or else at the slot's share with `lunch_estimated`. A toss-up day must pass with its planned lunch and with an ordered lunch at the slot's share. Approval does not run the checks again.

After a missed slot or a moved container, the agent replans with the same operations and runs `check_week` again.

## Ready-to-eat food

For an ordinary food, send `needs_buying: true` for an added row, extra servings or doubt. Send false only if the person said they have enough, the pantry shows enough, or these servings move off a `bought` row for that food. Omit the field for meal-kit meals and batch foods. A proposal to buy food needs a plan week.

The Week check and submit count food still to buy. Today, `read_plan`, the food chat and Home Assistant leave it out until confirmed. You can skip the proposal or log the food directly. An eat action on the proposal returns `food_not_bought`.

On Week, To buy lists servings and days. Tap Got it when you have the food, or Undo to put those servings back on the list. Both actions apply to the food's open rows from today on under each day's selected template. They update item revisions and leave the week revision alone. Replanning the same food keeps a bought row bought. A placed order can confirm groceries for a batch. Ready-to-eat items still need confirmation on Week.

## Recipes, drafts and graduation

A rotation recipe has a name, the slot it fills (such as `lunch`), a base container count from 1 to 12 and 1 to 40 inputs. Each input names one food and an amount in raw grams or in servings of the food's household measure. A food labeled per 1/4 cup dry, written as 4 servings, reads as "1 cup dry". Nutrition comes from the input labels, never from cooked weight.

`save_recipe` creates a recipe, or revises one when sent its `id` and `revision`. `drop_recipe` and `restore_recipe` take `id` and `revision`.

A new recipe starts as a draft, and a revision of an approved recipe returns it to draft. Either raises `recipe_draft`, "Approve Chicken and rice?", with the inputs and per-container nutrition. The person answers:

- Approve: the recipe is `approved`.
- Change, with a note of 1 to 500 characters: the recipe stays a draft and keeps the note. The agent reads it from `recipes` and saves a revision, which raises a new question.

`plan_batch` accepts only approved recipes (`recipe_not_approved`).

A recipe can also hold `source_url` (https), `source_name`, `source_changes` and `steps` (1 to 30, in order). `save_recipe` keeps any of these left out and clears any sent as null. `set_recipe_method` takes `id`, `revision` and the same fields, and leaves the state, inputs and nutrition alone, so an approved recipe stays approved. It refuses a draft with a change note (`recipe_change_requested`); answer the note with `save_recipe`. An open question for the recipe stays open and shows the new values. The recipe questions and the prep card show the steps and source, including for batches already planned. Steps are written in the agent's own words from the linked source, never from memory and never copied.

Mark every ingredient amount in a step with braces, such as `{6 cups}` or `{2}`. Leave times, temperatures and pan sizes outside braces. Numbers can be whole, decimal, fractional or mixed fractional. Recipe reads keep the markers for later edits. At scale 1, amounts appear exactly as written. For other scales, teaspoons and tablespoons under 1/2 round to eighths and larger amounts to quarters. Cups round to the nearest quarter or third. Grams and milliliters under 20 round to whole units and larger amounts to 5. Pounds and ounces round to tenths, other units to halves, and amounts without a unit to whole numbers. Each amount stays above zero. Steps without markers stay unchanged, and scaled batches show a note when none of their steps have markers. Invalid markers are refused with the step number. If the recipe inputs no longer match the planned batch closely, its steps show the original amounts and the prep card says "The recipe changed after this batch was planned".

Once the last five drafts (`graduation_count`) have each been approved unchanged on their first question, a new recipe skips the draft. It saves as `approved` and raises `recipe_joined`, "Chicken and rice joined your rotation. Keep it?". Keep leaves it approved. Drop marks it `dropped`; batches already made from it stay. Any Change answer resets the count. An Approve counts only on a recipe's first answered question; a recipe that joined and a superseded question do not count. Restoring a dropped draft raises a new Approve question.

Only the person can answer these questions. An agent token gets `person_only`.

`list_recipes` also searches saved recipes: `text` (recipe or ingredient name), `slot`, `kcal_min`, `kcal_max` and `protein_min` (per container), `exclude` (ingredient names, commas separate foods; not an allergy check) and `sort` (`name` or `protein_per_kcal`). All filters must hold. A search leaves dropped recipes out, and `left_out` counts the recipes it could not judge. The Recipes page, linked from You, uses the same operation and keeps the filters in its URL.

## Batches and containers

`plan_batch` takes a recipe, a container count, a slot (`template_id` and `position`, from `day_plans`), a `mutation_id` and the week's `week_revision`. It scales the recipe so each container is as close to the slot's kcal share as it can get without exceeding it, and rounds every input to a step: 5 g for grams, and a quarter serving for servings (never finer than a quarter of the label unit). If no rounded scale fits, it writes nothing and returns `batch_does_not_fit`. For example, with a recipe totaling 1,650 kcal at base (550 kcal per container), a batch of 3 containers and a 600 kcal lunch share, the inputs scale to about 1.09 times base and each container stays at or under 600.

The batch saves one per-container food, named "Chicken and rice (2026-01-04 batch)", with one serving per container. It keeps its rounded inputs, so a later recipe revision does not change it, and lists them as a cooking list in household measures, such as "1 1/4 cup dry rice" and "900 g raw chicken thighs".

Place a container with `plan_slot`, sending that food's `food_id` and `servings: 1`. Placement is rejected with `batch_fully_placed` when no container is free, `container_spoils` when the day is after its spoil-by, and `before_prep_day` when the container is still `planned_prep` and the day is before the batch's prep day.

On Week, tap Got the groceries when the ingredients are on hand. This works in an open draft week with no order or pantry connection. An agent can record a placed grocery order from the seven days before the batch's planned prep day. The person can also send an order reference, which follows the same checks. You can use Undo until you mark the batch prepped. After Undo, only the person can confirm the batch again.

The Week page and `read_week_context` report each batch's `step` as `planned`, `bought` or `cooked`. The `bought` field gives the active purchase's `id`, `source` and `at` time, or is null. Confirming or undoing a purchase leaves the week's revision unchanged.

`mark_batch_prepped` takes the `batch_id` and a `mutation_id`. Call it after the person says they cooked the batch. A new prep needs an active purchase and returns `batch_not_bought` if it has none. It moves the batch's containers to `fridge` with a spoil-by of today plus `keep_days`, and sends a pantry consumption request for each bound ingredient. It lists the rest as `not_consumed`. A container placed before today or after its spoil-by is released, and the sweep places it again.

A placed container in `planned_prep` is a proposal. Week shows it with “Not cooked yet”, and `read_week_context` marks it with `proposal: true`. Week checks and approval count proposals. `read_plan`, Today (including Next meal), the food chat, and Home Assistant meal buttons omit them. The day read also hides skipped items from batches that have not been marked prepped. A slot with only a proposal says “Nothing planned” on Today. Once `mark_batch_prepped` moves a placed container to the fridge, it appears in its slot automatically.

A container is `planned_prep`, `fridge`, `frozen`, `eaten` or `discarded`. `move_container`, `freeze_container` and `discard_container` take a `mutation_id`, the `container_id` and its current revision, and `move_container` also takes the target `day` and `position`. None of them changes the week's revision. Marking a container's planned item eaten with `planned_item_action` marks the container `eaten`, and skipping the item unlinks it.

## The off-plan rule

When Alex eats something other than the planned container, Tare moves the container to the next slot it fits before it spoils, or asks Alex to freeze it. The container sweep job does this every 15 minutes. It judges first, then moves.

**Judging ended slots.** A slot has ended when its window is over, except the day's last slot, which ends only when the day does.

- Other food was logged in the slot: the planned item is skipped and its container is unlinked, so it sits in the fridge unplaced.
- The container's own food was logged in the slot without the meal action: the item and the container are marked `eaten`. One logged entry credits at most one container.
- Nothing was logged: the item stays planned and linked through that day, because Alex may log late. Once the day has passed, the item stays planned and its container counts as unplaced.

**Moving unplaced fridge containers.** The sweep moves each one to the earliest later slot with the same slot name that:

- has not ended and is on or before the container's spoil-by day;
- is not on a free day and holds no logged food;
- was not skipped by the person and the day would still pass its nutrition check after the move.

It may bump a meal-kit meal, which stays on hand. It may take a lunch-order day's lunch: the day's budget use becomes `none` and the lunch order is cancelled. It will not do that when a lunch order that day is placed, placing or uncertain, or when Alex answered Yes to that day's lunch question. It never bumps ordinary food or another container. After each move it starts again from the container that spoils first, and it stops when a pass moves nothing. A move never changes the week's revision and never needs approval. While today has no chosen day type and the calendar answer is pending or unavailable, the sweep moves none of that person's containers in that run, though it still judges ended slots.

**The freeze notice.** Suppose Alex logs a restaurant lunch on Tuesday, Jan 6. The sweep skips Tuesday's item and frees container 1. Wednesday and Thursday hold containers 2 and 3. Friday is after the spoil-by of Thursday, Jan 8. Nothing fits, so on the first sweep pass that finds this, whatever the hour, Tare raises one `freeze_container` notice: "Freeze Chicken and rice 1? It spoils Thursday." A job retry returns the same open notice. Alex answers Frozen on the Questions screen, and the container becomes `frozen` with no spoil-by. The notice closes by itself if the container leaves the fridge, gets a live slot or passes its spoil-by day.

**An expired container gets no notice.** If a container is already past its spoil-by when the sweep finds it unfit, nothing is raised. Alex discards it from the prep view on the Week page.

The agent can make the same moves with the container operations. The sweep prefers moving over asking.

## Payers and budget days

A payer is a named entry in the plan settings, added, changed and removed under Ways to pay in Settings, or saved with `save_plan_settings`:

| Field | Meaning |
| --- | --- |
| `name` | For example `Work` or `Home card` |
| `daily_cents` | The amount per day in whole cents, 0 to 1,000,000 (anything else is `invalid_amount`), or `null` for no cap. Unspent money does not carry over |
| `weekdays` | Days it can spend on, such as `monday` |
| `windows` | One to four local spending windows, each `{ "start": "10:00", "end": "11:30" }` |
| `delivery` | `work` or `home`. A label: Tare stores no address here (for cards see The ordering driver) |
| `channels` | `groceries`, `lunch` or both |

The `payers` list replaces the saved list. A payer used by a lunch day or a live order intent from today onward cannot be removed or changed so it no longer fits (`payer_in_use`).

Each weekday records a budget use with `set_plan_day`:

- `none`: no order.
- `groceries`: a label for the plan. `add_order_intent` does not check it for a grocery intent; the payer's weekday, channel, window and daily amount still apply.
- `lunch`: the day carries a lunch order. It needs a payer whose channels include `lunch` and allow that weekday, a window and an estimate in cents. The check fails with `lunch_order_missing` until a lunch intent exists.
- `toss_up`: the day holds a prepped or pantry lunch, and Alex may order instead. When the day's lunch window opens in an approved week and the estimate fits the budget, Tare raises `order_lunch_today`, "Order lunch today? It fits the plan." Yes turns the day into a lunch day with an approved lunch order and leaves the prepped container unplaced for the sweep. No keeps the plan.

An order intent has a day, a purpose, a payer, a window and an estimated total. A grocery intent also has 1 to 60 lines. Each line has a name, quantity text, `estimate_cents` and a freshness: `staple`, `frozen`, or `fresh` with `keep_days` and an optional `freeze_on_arrival`. A grocery intent belongs to the week that contains its order day, and every line feeds the first prep day after that day. A `fresh` line whose order day plus `keep_days` falls before that prep day fails with `order_too_early`, unless it freezes on arrival. Raw chicken with a 2-day keep ordered on Tuesday for the next Sunday prep fails. Dry rice ordered on Monday passes. A capped payer's intents for one day, not counting cancelled or failed ones, cannot total more than `daily_cents` (`day_budget_exceeded`). `add_order_intent`, `change_order_intent`, `cancel_order_intent` and `read_order_intents` write and read them. Delivered groceries still enter the pantry through `record_grocery_order`.

An intent starts `unapproved` and becomes `approved` when the week is approved. An intent added or changed after approval starts `approved`, flagged as changed after approval. When the driver reports its cart, Tare raises `confirm_order`, or `order_over_limit` when the cart is over the limit, and the driver cannot claim the intent until it is answered. Every cart asks, lunch or groceries, with `auto_order` on too.

**The open question: can the work budget pay at a grocery store?** Until it is answered, give the work payer only the `lunch` channel. If it can, add `groceries` to the work payer's channels. This is a settings change, not a code change.

**Groceries on the person's own card need no intent.** The planning agent gives the person a shopping list sorted by store and logs the receipt into the pantry after a yes. `check_week` never asks for a grocery intent. Tare still accepts one on a payer such as "Home card", whose channels include `groceries`.

## The Saturday low-staples check

With a Sunday prep day, the agent builds and submits next week on Saturday, and the approval covers the week's meals and its weekday grocery orders. Before it writes those orders, it checks which staples are running low.

1. **Set minimums.** `save_shopping_minimum` takes a Grocy `product_id`, a `min_stock_amount` and a `store` name, or `null` for none. It creates the store if Grocy has none by that name. For example, give dry rice a minimum of 2 bags. Repeating the call after a failure is safe.
2. **Read what is low.** The `shopping` part of `read_week_context` lists Grocy's shopping list and every product below its minimum that is not on the list yet. Those items have `id: null` and `below_minimum: true`. The read adds nothing to Grocy. A deactivated product is skipped. `stock_as_of` says when Tare last read the stock. It is `unavailable` with a reason when the pantry is not connected.
3. **Order the staples.** The agent adds the low staples as `staple` lines to a grocery intent. A staple passes the timing check on any weekday.
4. **Update Grocy's list, if needed.** `refresh_shopping_list` is a separate operation. It adds products below their minimum to Grocy's shopping list and then reads the list grouped by store.

The check is only as good as the stock. Grocy supplies the barcode scanner and product lookup (see [deploy.md](deploy.md)). Scanning items in and out keeps Grocy's stock right, and while the pantry is connected Tare reads that stock into its snapshot every 5 minutes. A wrong count in Grocy shows up as a wrong "low" or "not low" here. Tare runs no Saturday job for this; it is part of step 6 of the build loop.

## A day at home

In an approved week, the person can move one day's orders to home delivery, and back, from their browser session (`POST /api/plan/orders/day-delivery`). An agent token cannot.

- Lunch and grocery orders keep their ids, lines and windows and take a payer with the target delivery, such as "Home card". Their carts are cleared and each new cart needs confirmation, so nothing is ordered until the person confirms.
- One payer that fits is used. With several, the person names one. With none, add one in Settings.
- A placed order stays, and the reply says so. The day is refused while an order is `placing` or `uncertain`. If any order cannot move, for example over a daily amount, none moves.
- When only the stored lunch window has ended, the day's other open orders still move and the stored lunch stays as it is.
- With no live order on a lunch or toss-up day, only the day's lunch payer changes, and nothing is ordered.
- The driver retires the office cart and builds one for home, trying the planned dish first. While it works on that cart, it makes home the default address of the whole DoorDash account, then switches it back. It builds grocery carts only when a store is set in its own config. It checks them out only when two switches there are on: one for all checkout and one for groceries. Both are off by default. Items sold by weight go in the cart only after the person has picked the product once. DoorDash shows an estimated price for them, so the final charge can be higher.

## The ordering driver

An order intent is a planned order (lunch or groceries) with a payer, a day and a window. A driver is a program with an agent token that does the checkout. Tare decides what is allowed; the driver builds the cart, checks out, and reports what happened. Tare never sends the driver an instruction to buy: it only answers the five operations below.

Every call is scoped to the token's owner. Another person's intent reads as `not_found`.

### Operations

| Operation | Use |
| --- | --- |
| `report_payment_cards` | The whole card list on the ordering account, replacing the stored one: 0 to 30 cards, each with the vendor's opaque `card_id`, a `brand` (up to 20 characters, no digits) and `last_four` (four digits as a string). Ids must be unique, and an id that is a card number (13 to 19 digits passing the Luhn check, spaces and hyphens aside) is refused. An empty list means the account has no cards, which differs from never reported. The reply holds only `reported_at`. No operation returns the list to an agent. |
| `list_due_orders` | Today's intents the driver can act on: approved or claimable, window open now, and the payer still allowing that channel, weekday and window. Each is `needs_cart` or `claimable`, with its lines or lunch estimate, payer and delivery labels, the window and its end as an ISO instant (`window_end`), `card_id` (the card chosen for the payer, `null` for the account's default), remaining budget, allowance, tip ranges, `weather_extra_cents` (0 when off), the current cart and the reason the last attempt failed. |
| `report_order_cart` | The cart the driver built, with `distance_miles` (0 to 100) when known and `weather_extra_cents` when an extra applied, while the window is open. It also takes the due order's `payer` and `delivery`: a mismatch is refused (`cart_payer_mismatch`), and a home delivery order needs both (`cart_payer_required`). It never starts checkout. The reply gives the next state and the reason for it. |
| `claim_order` | Starts checkout on a `claimable` intent, with the `intent_id` and a UUID `mutation_id`. The reply's `claim` holds the cart, labels, `card_id`, `window_end` and `expired`. A replay returns the card the first claim stored. A chosen card that is not in the last reported list is refused (`payer_card_missing`): nothing is written and the intent stays claimable. |
| `report_order_result` | How a claimed checkout ended: `placed`, `failed` or `cart_changed`, keyed by the claim's `mutation_id` and the intent id. |

The bad-weather extra is part of `tip_cents`. The driver takes the amount from the due order it built the cart from, adds it to the tip once before any limit check, and reports it as `weather_extra_cents`, omitted when none applied. Tare only checks that it is between 0 and `tip_cents`. After a claim the driver does not read the weather again; on `cart_changed` it sends the claimed cart's extra if the tip still includes it. A repeat report that differs only in this field counts as the same cart. Order questions say how much of the tip is the extra.

A grocery report may list the planned lines the store could not supply, in `unmatched_lines`: 0 to 60, each with the planned `name`, `quantity` text and a `reason` (`no_match`, `several_matches`, `size_unclear`, `pack_too_large`, `sold_by_weight` or `refused_by_store`). The confirm and over-limit questions name them, the card of every order question lists them, and the due and claim views return them; older carts read as an empty list. A lunch cart with any is refused (`unmatched_lines_on_lunch`). Send the list again on `cart_changed`. A different set of names and quantities is a different cart; a different reason or order is not.

### Cards

In Settings, each saved payer has a card: the account's default, or one from the last reported list. Only the person's browser session can read or change it (`read_payment_cards`, `set_payer_card`). The choice is kept under the payer's name, ignoring case, so an edit or a remove and re-add keeps it. When an active payer's chosen card leaves the list, Tare asks once; dismissing the question picks nothing, and it closes when the card returns, the choice changes or the payer is removed. A driver that does not read `card_id` pays with its own configured card.

Deploy Tare before the driver sends either field: an older Tare rejects the report, and the driver stops ordering for that window.

The driver never resolves an `uncertain` order. The person does that in the app (see Window close and resolve).

### States the driver sees

| State | Meaning | Driver does |
| --- | --- | --- |
| `approved` | Covered by the week's approval, no cart yet | Build a cart and report it |
| `awaiting_confirm` | Tare needs the person's answer (a new or changed cart, or a cart over the limit) | Nothing; list again later |
| `claimable` | The cart is confirmed and within limits | Claim it |
| `placing` | Claimed; checkout is under way | Check out and report the result |
| `placed` | The order went through | Nothing |
| `failed` | Nothing was bought and it cannot be retried (the window is over, or the person said it was not placed) | Nothing |
| `uncertain` | The outcome is unknown or over the allowance | Nothing; the person decides |
| `cancelled` | The window closed with no checkout, or the person cancelled | Nothing |

An `unapproved` intent is never listed.

### Confirmation questions

When a cart report, a claim or a checkout result sends an intent to `awaiting_confirm` for a reason, Tare asks the person in the same call, so the driver never raises a question itself:

- `confirm_order`, for any new or changed cart within limits. Yes makes the intent `claimable` while the cart is within limits; No cancels it.
- `order_over_limit`, for a cart or a claim over the limit. Approve once allows the shown out-of-pocket amount for that cart only; Skip cancels the intent.

If a Yes finds the cart over its allowance, or an Approve once finds the amount higher than the one shown, the person gets an `order_over_limit` question with the current amount and the intent stays `awaiting_confirm`. A different cart closes the open question, and replaces it when the new cart needs an answer; an identical report leaves it open. Only the person can answer; an agent token gets `person_only`. The driver does nothing while a question is open; list due orders again later.

### Retry rules

- A claim over the limit returns `over_limit: true`, `state: "awaiting_confirm"` and `claim: null`, and writes no claim. The intent waits for the person; list due orders again later.
- The first result for a claim wins. A later report returns `applied: false` with the stored result in `claim.result`. A report that arrives after the person resolved the intent also returns `applied: false`, and nothing is stored.
- A claim is void once `claim.window_end` passes (`claim.expired` is true). Do not check out after `claim.window_end`.
- Use a new `mutation_id` for each new attempt: after `cart_changed`, after a `failed` result inside the window (and after reporting a new cart), and after the person approves again. Repeating an id replays the first claim.
- `failed` and `cart_changed` mean nothing was bought. If the outcome is unknown, report nothing and let the window-close job move the intent to `uncertain`.
- Tare checks a `placed` total against the payer's remaining budget and the cart's allowance. The driver's own out-of-pocket figure is kept for audit only.

### Window close and resolve

The window-close job runs every minute. Once an intent's window ends, the job cancels it if it is `unapproved`, `approved`, `awaiting_confirm` or `claimable`. A `placing` intent ends with its claim's `window_end`; if no result has arrived by then, it becomes `uncertain` and the person is asked whether the order went through. The job leaves `uncertain`, `placed`, `failed` and `cancelled` intents alone.

A result can still arrive after that. The first result for the claim is stored, unless the person has already resolved it (then the reply is `applied: false` and nothing is stored). A `placed` result moves an `uncertain` intent to `placed`, or leaves it `uncertain` when the total is over the allowance. `failed` and `cart_changed` move it to `failed`. An `uncertain` intent with a `placed` result counts at that result's total. Each time a result leaves the intent `uncertain`, the open question is replaced with one that shows the result's total and overage.

`resolve_order` is for the person, in the app only; the driver never calls it. It takes the intent id, a UUID `mutation_id` and an `outcome`:

- `placed`, with `total_cents`: the total counts against the intent's own day.
- `not_placed`: the intent becomes `failed`.
- `abandoned`: the intent becomes `cancelled`.

Repeating the same `mutation_id` with the same intent, outcome and `total_cents` returns the stored resolution; any other combination is a 409 `mutation_conflict`. The driver's own result is never overwritten.

The question is a second way to resolve an `uncertain` intent. It is an open `order_uncertain` question with the same three outcomes: Placed (with a total, which may be 0), Not placed and Abandoned. Placed without a total is rejected with 400 `invalid_answer` and changes nothing. Only the person can answer; an agent token gets `person_only`. An answer resolves the intent exactly as `resolve_order` does, without a `mutation_id`, and closes the question, as does a `resolve_order` call.

### Example

All names and amounts are made up. A person on UTC has a lunch intent (id 41) for Monday, 10:00 to 11:30, on payer "Work" with 2500 cents left and a 400 cent allowance.

1. At 10:05 `list_due_orders` returns intent 41 as `needs_cart`.
2. The driver builds a 2100 cent cart and calls `report_order_cart` with `intent_id: 41`, two items, `subtotal_cents: 1900`, `tip_cents: 200` and `total_cents: 2100`. A lunch always needs the person's answer, so the reply is `state: "awaiting_confirm"`, `reason: "needs_confirmation"`.
3. The same call raised a `confirm_order` question: "Place this order for $21.00?". The person answers Yes in the app. At 10:20, `list_due_orders` returns intent 41 as `claimable`.
4. The driver calls `claim_order` with `intent_id: 41` and `mutation_id: "0b1f6d1e-5c2a-4d7e-9a3b-2f4e8c1d7a90"`. The reply has `state: "placing"` and `claim.window_end: "2026-01-05T11:30:00.000Z"`.
5. Checkout succeeds. The driver calls `report_order_result` with the same `mutation_id`, `intent_id: 41` and `result: { kind: "placed", total_cents: 2100, out_of_pocket_cents: 0, external_order_id: "example-1001" }`. The reply is `applied: true`, `state: "placed"`.

If the result in step 5 never arrives, the intent becomes `uncertain` at 11:30 and the person decides what happened.

## Restaurant items on a lunch

When a lunch cart names a restaurant item, the week check counts the lunch by that item's known calories and protein in place of the lunch slot's share. If either value is unknown, the check uses the share and reports `lunch_estimated`. Logged intake still wins.
