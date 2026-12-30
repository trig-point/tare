## ADDED Requirements

### Requirement: Plan settings
Each person SHALL have plan settings, read and saved through owner-only operations available to the browser and to agents: a protein floor in grams, a kcal ceiling, the prep weekday (default Sunday), the days cooked food keeps (default 4, integer from 1 to 7), the free days allowed per week (default 1, integer from 0 to 7), and the graduation count for recipe drafts (default 5, integer from 1 to 20). An unset protein floor SHALL default to today's protein target and an unset kcal ceiling to today's base kcal target without the activity bonus. A changed prep weekday SHALL apply only to weeks that start after every week that is not closed has ended, so no day belongs to two weeks. Out-of-range values SHALL be rejected with a stable error code. Another person's settings SHALL never be read or changed.

#### Scenario: Defaults from the daily target
- **WHEN** a made-up person with a 2,100 kcal base target and a 150 g protein target has saved no floor or ceiling
- **THEN** the plan limits read as at least 150 g protein and at most 2,100 kcal

#### Scenario: Keep days out of range
- **WHEN** a person saves cooked food keeping 9 days
- **THEN** the save is rejected with a stable error code and the settings are unchanged

#### Scenario: Two people
- **WHEN** one person saves plan settings
- **THEN** another person's settings are unchanged and unreadable to the first

### Requirement: Plan week
A plan week SHALL be the seven days starting on the person's prep weekday. A person SHALL have at most one week per start day. Each week SHALL have a state (`draft`, `submitted`, `approved` or `changes_requested`) and an optional change note; a week whose last day has ended SHALL be closed. Each week SHALL have a revision that advances on every agent planning write (a planned item placed through `plan_slot`, a day setting, a batch, an order intent); container moves, sweep moves, meal actions, intake logging, driver reports and cancellations other than an agent cancel SHALL NOT advance it. Each day of the week SHALL record a `free` flag, its budget use (`none`, `groceries`, `lunch` or `toss_up`) and, when its budget use is `lunch` or `toss_up`, its payer, window and estimated lunch total. A day's type SHALL stay recorded only in the existing day type choices. Starting a week SHALL be idempotent per start day. Marking more days free than the setting allows SHALL be rejected with a stable error code. Planning writes SHALL carry the week's revision, and a stale revision SHALL be rejected; this includes `plan_batch` and `plan_slot` calls with a `day`. A `plan_slot` call without a `day` SHALL need no week revision, and SHALL advance the revision of a week that contains today. Reads, with or without a `day`, SHALL never advance a revision. Operations that act on a week (`check_week`, `submit_week`, `read_week_context` and the Week page's read) SHALL take an optional week start and, without one, SHALL use the next week when it exists, otherwise the week containing today.

#### Scenario: Start next week
- **WHEN** an agent starts a week on Saturday for a person whose prep weekday is Sunday
- **THEN** a draft week covering the next Sunday through Saturday is created with seven days

#### Scenario: Start the same week twice
- **WHEN** the same week is started again
- **THEN** the existing week is returned and no second week is created

#### Scenario: Too many free days
- **WHEN** a person allowed one free day marks a second day free
- **THEN** the write is rejected and the week is unchanged

#### Scenario: Two open weeks on Saturday
- **WHEN** on Saturday the approved week ends today and next week's draft exists
- **THEN** `check_week` without a week start checks next week, and with this week's start checks this week

### Requirement: Planning future days
`plan_slot`, `read_day_plan` and `read_plan` SHALL accept a day that is today or a later day inside a week that is not closed, whatever its state. Without a day they SHALL use today. A future day SHALL use that day's selected day type and template. A day that is before today, or after today and outside every week that is not closed, SHALL be rejected with a stable error code. Planning a future day SHALL advance that week's revision. `plan_slot` SHALL reject a meal-kit meal that is already planned in as many open items as its quantity on hand. `set_day_type` SHALL keep accepting any day, SHALL advance the revision of a week containing that day, and on a future day inside a week SHALL mark that day's open planned items under the previous template skipped and unlink their containers in the same transaction, so the agent replans the day and the sweep re-places the containers.

#### Scenario: Plan Wednesday's lunch on Saturday
- **WHEN** an agent plans a container food in Wednesday's lunch slot of the draft week
- **THEN** Wednesday's plan in `read_week_context` shows the uncooked proposal with its item ID and revision, and `read_plan` omits it until the batch is marked prepped

#### Scenario: Day outside every open week
- **WHEN** an agent plans a slot two weeks ahead with no week started there
- **THEN** it is rejected and nothing is planned

#### Scenario: Revising after a Change answer
- **WHEN** the person answered Change on a week and the agent plans a slot in it
- **THEN** the slot is planned and the week's revision advances

#### Scenario: No day given
- **WHEN** `plan_slot` is called without a day
- **THEN** it plans today's slot exactly as before this change

### Requirement: Week checker
The system SHALL check a week by summing, for each day the check scope rule in the week-approval capability covers, the nutrition of its planned items: a food's nutrition times its servings, and a meal-kit meal's known nutrition. A lunch day's lunch slot SHALL count the nutrition of the restaurant item its lunch intent's cart orders when that nutrition is known; otherwise it SHALL count at its share of the day's limits and the day SHALL report `lunch_estimated`, which does not fail it. A toss-up day SHALL be checked twice, once with its planned lunch and once with the lunch slot at its share, and SHALL pass only if both pass. A day SHALL pass when its protein is at least the floor and its kcal is at most the ceiling. A failing day SHALL report its totals and each reason: `protein_short`, `kcal_over`, `unknown_nutrition` (a planned meal-kit meal without known nutrition) or `empty_slot` (a slot with no planned item on a day that is not free and whose slot is not a lunch-order slot). The checker SHALL never add, remove or change a planned item. `check_week` SHALL return the per-day result for the chosen week, together with the order checks' reasons (`order_too_early`, `lunch_order_missing`), and SHALL mark the days before today as not judged. `submit_week` SHALL run the same checks over the same days; approval SHALL NOT run them.

#### Scenario: A day that fits
- **WHEN** a made-up person's limits are 150 g and 2,100 kcal and Tuesday's planned items total 156 g protein and 2,040 kcal
- **THEN** Tuesday passes

#### Scenario: Protein short
- **WHEN** Thursday's planned items total 138 g protein and 1,900 kcal
- **THEN** Thursday fails with `protein_short` and its totals

#### Scenario: Unknown meal-kit nutrition
- **WHEN** Friday's dinner is a meal-kit meal whose nutrition question is open
- **THEN** Friday fails with `unknown_nutrition`

#### Scenario: Free day
- **WHEN** Saturday is marked free and has no planned items
- **THEN** Saturday is not checked and does not fail the week

#### Scenario: Toss-up day
- **WHEN** Monday is a toss-up day whose planned lunch passes but an ordered lunch at the slot's share would leave protein short
- **THEN** Monday fails with `protein_short`

### Requirement: Week context for agents
`read_week_context` SHALL return in one owner-scoped read, for the chosen week: the plan settings and limits, the week with its state, revision and change note, each day's day type, budget use and payer, the slot shares of each day's template, the rotation recipes with per-container nutrition, open batches and their containers, meal-kit meals on hand, the pantry suggestion context, the shopping list below minimums, the payers, and a short list of restaurant picks. Each part that is unavailable (no pantry configured, no restaurant items) SHALL be reported as unavailable, never as empty. It SHALL make no writes of its own beyond the existing target catch-up that every plan read makes, and none to Grocy's shopping list: the shopping part SHALL be read without adding missing products.

#### Scenario: Pantry not configured
- **WHEN** an install has no Grocy connection
- **THEN** the context marks the pantry parts as unavailable and still returns the rest

#### Scenario: Change note
- **WHEN** the person answered "Change" with a note on the week
- **THEN** the context returns the week as `changes_requested` with that note

#### Scenario: Below-minimum product not on the list
- **WHEN** a product is below its shopping minimum and Grocy's shopping list does not hold it
- **THEN** the context lists it as below minimum and Grocy's shopping list is unchanged

### Requirement: Week page
The web app SHALL show a Week page for the chosen week, defaulting as the other week operations do and letting the person switch between the open weeks: each day with its slots, planned items, totals against the limits and the checker's result; the batches to prep with their inputs in household measures; the fridge containers with their spoil-by dates; each weekday's budget use and order intents with their payer and state; and the week's approval state with a link to an open approval question. It SHALL fit a phone-width screen.

#### Scenario: Failing day on the page
- **WHEN** the person opens the Week page and Thursday fails the checker
- **THEN** Thursday shows its totals and the reason

#### Scenario: No week yet
- **WHEN** the person has no week that is not closed
- **THEN** the page says no week is planned

### Requirement: Ready-to-eat food to buy is a proposal

`plan_slot` SHALL require a boolean `needs_buying` on ordinary food after the food is read and before stale revision checks (`needs_buying_required`). It SHALL reject the field for meals or batch foods (`needs_buying_not_allowed`) and reject `true` outside a week (`purchase_requires_week`). It SHALL return `purchase`, with null for a new row when the flag is `false` or inapplicable. `true` sets `to_buy`. The `bought` status belongs to the open row in its slot. Replanning that row with the same food SHALL preserve `bought`, including when servings change. An agent setting `false` on the same `to_buy` row SHALL receive `person_only`, even when the rest is unchanged. A different food takes the request's value. An unchanged write SHALL leave both revisions alone.

`to_buy` SHALL count for week checks and submission. An open `to_buy` row SHALL show “Not bought yet” on Week and appear as a proposal in the week context. A skipped row SHALL show “Skipped” on Week. `read_plan`, Today, food chat and Home Assistant SHALL omit `to_buy` in all item states, including skipped. Both eat actions SHALL refuse it with `food_not_bought` before writing. Skip and direct food logging SHALL still work.

Week SHALL show To buy above the days, with servings and days per food, even when the week has no batches. It SHALL list each other open week's foods to buy and link to that week. Got it and Undo SHALL be browser-only operations taking `week_start` and `food_id`. The list and operations SHALL use only the person's open rows from today through that week under each day's selected template. Got it changes `to_buy` to `bought`; Undo changes `bought` to `to_buy`, including after a reload. Both states can appear for the same food. A changed item's revision SHALL advance, the week's SHALL stay the same, and an empty update SHALL succeed. An unknown week or food SHALL return 404 and an ended week 409 `week_closed`. Both actions SHALL refresh Week, Today and days. Placed orders cannot confirm these rows.
