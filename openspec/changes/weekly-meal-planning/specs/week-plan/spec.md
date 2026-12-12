## ADDED Requirements

### Requirement: Plan settings
Each person SHALL have plan settings, read and saved through owner-only operations available to the browser and to agents: a protein floor in grams, a kcal ceiling, the prep weekday (default Sunday), the days cooked food keeps (default 4, integer from 1 to 7), the free days allowed per week (default 1, integer from 0 to 7), and the graduation count for recipe drafts (default 5, integer from 1 to 20). An unset protein floor SHALL default to today's protein target and an unset kcal ceiling to today's base kcal target without the activity bonus. Out-of-range values SHALL be rejected with a stable error code. Another person's settings SHALL never be read or changed.

#### Scenario: Defaults from the daily target
- **WHEN** a made-up person with a 2,300 kcal base target and a 170 g protein target has saved no floor or ceiling
- **THEN** the plan limits read as at least 170 g protein and at most 2,300 kcal

#### Scenario: Keep days out of range
- **WHEN** a person saves cooked food keeping 9 days
- **THEN** the save is rejected with a stable error code and the settings are unchanged

#### Scenario: Two people
- **WHEN** one person saves plan settings
- **THEN** another person's settings are unchanged and unreadable to the first

### Requirement: Plan week
A plan week SHALL be the seven days starting on the person's prep weekday. A person SHALL have at most one week per start day. Each week SHALL have a state (`draft`, `submitted`, `approved` or `changes_requested`), a revision that advances on every write to the week, its days or its planned items, and an optional change note. Each day of the week SHALL record its day type, a `free` flag and its budget use (`none`, `groceries`, `lunch` or `toss_up`). Starting a week SHALL be idempotent per start day. Marking more days free than the setting allows SHALL be rejected with a stable error code. Writes SHALL carry the week revision, and a stale revision SHALL be rejected.

#### Scenario: Start next week
- **WHEN** an agent starts a week on Saturday for a person whose prep weekday is Sunday
- **THEN** a draft week covering the next Sunday through Saturday is created with seven days

#### Scenario: Start the same week twice
- **WHEN** the same week is started again
- **THEN** the existing week is returned and no second week is created

#### Scenario: Too many free days
- **WHEN** a person allowed one free day marks a second day free
- **THEN** the write is rejected and the week is unchanged

### Requirement: Planning future days
`plan_slot`, `read_day_plan` and `set_day_type` SHALL accept a day that is today or inside the person's current draft or approved week. Without a day they SHALL behave as before and use today. A future day SHALL use that day's selected day type and template. A day outside today and the current week SHALL be rejected with a stable error code. Planning a future day SHALL advance the week revision.

#### Scenario: Plan Wednesday's lunch on Saturday
- **WHEN** an agent plans a container food in Wednesday's lunch slot of the draft week
- **THEN** reading Wednesday's plan shows it, and today's plan is unchanged

#### Scenario: Day outside the week
- **WHEN** an agent plans a slot two weeks ahead
- **THEN** it is rejected and nothing is planned

#### Scenario: No day given
- **WHEN** `plan_slot` is called without a day
- **THEN** it plans today's slot exactly as before this change

### Requirement: Week checker
The system SHALL check a week by summing, for each day that is not free, the nutrition of its planned items: a food's nutrition times its servings, and a meal-kit meal's known nutrition. A lunch day's lunch slot SHALL count at its share of the day's limits. A toss-up day SHALL be checked twice, once with its planned lunch and once with the lunch slot at its share, and SHALL pass only if both pass. A day SHALL pass when its protein is at least the floor and its kcal is at most the ceiling. A failing day SHALL report its totals and each reason: `protein_short`, `kcal_over`, `unknown_nutrition` (a planned meal-kit meal without known nutrition) or `empty_slot` (a slot with no planned item on a day that is not free and whose slot is not a lunch-order slot). The checker SHALL never add, remove or change a planned item. `check_week` SHALL return the per-day result for the current week.

#### Scenario: A day that fits
- **WHEN** a made-up person's limits are 170 g and 2,300 kcal and Tuesday's planned items total 176 g protein and 2,210 kcal
- **THEN** Tuesday passes

#### Scenario: Protein short
- **WHEN** Thursday's planned items total 158 g protein and 2,050 kcal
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
`read_week_context` SHALL return in one owner-scoped read: the plan settings and limits, the current week with its state, revision and change note, each day's day type and budget use, the slot shares of each day's template, the rotation recipes with per-container nutrition, open batches and their containers, meal-kit meals on hand, the pantry suggestion context, the shopping list below minimums, the payers, and a short list of restaurant picks. Each part that is unavailable (no pantry configured, no restaurant items) SHALL be reported as unavailable, never as empty. It SHALL write nothing.

#### Scenario: Pantry not configured
- **WHEN** an install has no Grocy connection
- **THEN** the context marks the pantry parts as disabled and still returns the rest

#### Scenario: Change note
- **WHEN** the person answered "Change" with a note on the week
- **THEN** the context returns the week as `changes_requested` with that note

### Requirement: Week page
The web app SHALL show a Week page for the current week: each day with its slots, planned items, totals against the limits and the checker's result; the batches to prep with their inputs in household measures; the fridge containers with their spoil-by dates; each weekday's budget use and order intents with their payer and state; and the week's approval state with a link to an open approval question. It SHALL fit a phone-width screen.

#### Scenario: Failing day on the page
- **WHEN** the person opens the Week page and Thursday fails the checker
- **THEN** Thursday shows its totals and the reason

#### Scenario: No week yet
- **WHEN** the person has no current week
- **THEN** the page says no week is planned
