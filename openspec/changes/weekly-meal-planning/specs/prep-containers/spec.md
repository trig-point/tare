## ADDED Requirements

### Requirement: Batches and containers
A batch from `plan_batch` SHALL belong to one person and one week, record its recipe and revision, scale, rounded inputs with their serving amounts, container count, per-container food and planned prep day, and own one container row per container. A container SHALL be in one state: `planned_prep`, `fridge`, `frozen`, `eaten` or `discarded`, with a revision, and SHALL record the planned item it fills, if any. Placing a container's food in a slot SHALL link that planned item to one container of the batch that is `planned_prep` or `fridge` and has no planned item, and SHALL be rejected when none remains. A container SHALL fill at most one open planned item. A planned item that receives a container SHALL have a null purchase value, including when a move reuses a ready-to-eat food row. Placing a container's food on a day after its spoil-by day SHALL be rejected with a stable error code, using the container's stored spoil-by once it is in the fridge and the batch's planned prep day plus the keep setting before that. When `plan_slot` replaces a container's food in an existing planned item with another reference, the container SHALL be unlinked in the same transaction. Another person's batches and containers SHALL never be read or changed.

#### Scenario: Plan four lunches from one batch
- **WHEN** an agent plans a 4-container batch and places its food in Monday to Thursday lunch
- **THEN** each of the four containers is linked to one of those planned items

#### Scenario: More placements than containers
- **WHEN** an agent places the same batch's food in a fifth slot
- **THEN** it is rejected with a stable error code and the fifth slot is unchanged

#### Scenario: Placed past spoil-by
- **WHEN** a batch planned for Sunday prep with the default keep of 4 days is placed in Friday's lunch
- **THEN** it is rejected and Friday's lunch is unchanged

#### Scenario: Container replaced in its slot
- **WHEN** an agent replaces Tuesday's planned container with a pantry food through `plan_slot`
- **THEN** the container is unlinked, and eating Tuesday's lunch does not mark it eaten

### Requirement: Uncooked placements are proposals
A planned item linked to a `planned_prep` container SHALL be a proposal. `read_plan`, Today, Next meal, the food chat and Home Assistant meal buttons SHALL omit proposals. The day read SHALL also omit skipped items whose food belongs to a batch that has not been marked prepped. Today SHALL show “Nothing planned” in a slot with only a proposal. Week SHALL show the proposal as “Not cooked yet”, and `read_week_context` SHALL include its item ID and revision. The week checker and approval SHALL count the proposal. Once `mark_batch_prepped` moves the container to the fridge, the item SHALL appear in the day plan if it is still linked.

### Requirement: Confirming groceries for a batch

`mark_batch_bought` confirms an owned batch's groceries with a mutation ID and optional `order_intent_id`. A new confirmation requires an open week, an unprepped batch with at least one `planned_prep` container, and no existing active purchase. A matching mutation replays the original receipt before new-write checks, and a different batch or order reference for that mutation returns `mutation_conflict`.

An agent SHALL supply an order reference or receive `person_only`. An agent also receives `person_only` on a new confirmation after a purchase for that batch was undone. A supplied reference SHALL name the person's placed grocery intent, dated from seven days before the planned prep day through the day before it. Otherwise, the operation returns `order_not_for_batch`. Unmatched lines on the placed claim's cart return `order_lines_unmatched`. Valid references record `plan_order` as the purchase source, including when a person supplies one. A person's confirmation without a reference records `person`. One order MAY back several batches. Refusals SHALL leave state unchanged.

A browser user can undo by the exact purchase ID with `unmark_batch_bought` until the batch is prepped. Undo SHALL keep the original receipt for replay. Retrying either operation SHALL leave any newer receipt untouched. Neither operation SHALL advance the week revision.

`read_week_context` SHALL list the placed grocery intents for the week's prep day in `placed_grocery_orders`, using the same eligibility rule. Each entry SHALL include the placed cart's items and flag whether it has unmatched lines. Tool instructions SHALL tell the agent to compare those items and known stock with the batch's inputs, and to leave confirmation to the person when coverage is incomplete.

The Week page and `read_week_context` SHALL return `step` and the active `bought` receipt (`id`, `source`, `at`) or null. A prep receipt takes precedence over an active purchase when deriving the step. An uncooked batch with a purchase remains a proposal. Week SHALL offer Got the groceries for a planned batch and Mark prepped for a bought batch when a planned container exists. It SHALL offer Undo for an uncooked batch with an active purchase.

### Requirement: Marking a batch prepped
A new prep with no active purchase SHALL return `batch_not_bought` before writing. Existing prep receipts SHALL remain replayable.
`mark_batch_prepped` SHALL, in one transaction and idempotent by mutation id, move the batch's `planned_prep` containers to `fridge`, set each one's spoil-by to the day it is marked prepped plus the keep setting, unlink any container whose planned item is on a day before that prep day or after that spoil-by so the sweep re-places it, and create one pantry consumption request for each stored input that has a valid pantry binding, with the amount equal to the input's servings times the binding's amount per serving; a gram input SHALL first be converted to servings through the food's weight serving. The requests SHALL carry the batch in a `prep_batch_id` source column in place of an intake, with a client id derived from the batch and the input's position so a replay cannot create a second request, and SHALL then follow the existing dispatch, uncertain and reconcile rules unchanged. Inputs without a binding SHALL be reported as not consumed. The per-container food cannot be bound, so eating a container SHALL create no consumption request.

#### Scenario: Prep on Sunday
- **WHEN** a person marks a bought 4-container batch prepped on a Sunday with the default keep of 4 days
- **THEN** the containers are in the fridge with a spoil-by of Thursday, and each bound input has one pending consumption request

#### Scenario: Retry
- **WHEN** marking prepped is retried with the same mutation id
- **THEN** each bound input still has exactly one consumption request

#### Scenario: Unbound input
- **WHEN** one input has no pantry binding
- **THEN** the batch is prepped and the response lists that input as not consumed

### Requirement: Containers follow meal actions
Eating a container's planned item, in full or in part, through `planned_item_action` SHALL mark the container `eaten` in the same transaction, and SHALL be rejected with a stable error code naming the batch while the container is still `planned_prep`. Skipping it SHALL leave the container in its state (`fridge`, or `planned_prep` before prep) and unlink it from that planned item. When the slot's window has ended with the item still planned and other intake logged in that slot, the sweep SHALL mark the item skipped and unlink the container the same way; this includes a `planned_prep` container and intake recorded on another item's meal action. When the slot's window has ended and the batch's own food was logged in it outside a meal action, the sweep SHALL mark the item and the fridge container eaten. An intake entry SHALL credit at most one container, regardless of the order the sweep judges containers in, and the credit SHALL hold through later sweeps, time edits and backfilled entries. Own food credited to another container of the same food SHALL neither eat nor release this one; other intake, including an entry from a meal action, still releases it. A slot that ended with no intake logged SHALL keep the item planned and linked through its day, because the person may log late; once that day has passed the item stays planned, and its container counts as unplaced until a move succeeds. Every slot of a past day is judged, whatever its spoil-by, under the item's own template. A container SHALL be moved, frozen or discarded through owner-only operations with its revision and a mutation id; moving SHALL relink it to a planned item in a later slot on or before its spoil-by day, and freezing SHALL clear its spoil-by and unlink it, marking its planned item skipped.

#### Scenario: Ate the planned container
- **WHEN** the person marks Tuesday's planned container lunch as eaten
- **THEN** intake is logged and the container is `eaten`

#### Scenario: Ate something else for lunch
- **WHEN** the person logs a restaurant lunch in Tuesday's lunch slot while a container is planned there, and the lunch window ends
- **THEN** the planned item is skipped and the container is in the fridge with no planned item

#### Scenario: Ate the container's food outside the action
- **WHEN** the person logs the batch's own food, with a side dish, in Tuesday's lunch slot without using the meal action, and the lunch window ends
- **THEN** the planned item and the container are `eaten`

#### Scenario: One serving, two containers of the same food
- **WHEN** two containers of one batch sit in Tuesday's lunch slots under two day types, and the person logs one serving of the batch's food
- **THEN** one container is `eaten` and the other stays planned for Tuesday's lunch, and sweeps on Tuesday change neither

#### Scenario: Lunch not logged yet
- **WHEN** Tuesday's lunch window ends with no intake logged in it
- **THEN** the container stays planned for Tuesday's lunch

#### Scenario: Freeze
- **WHEN** the person freezes a fridge container
- **THEN** it is `frozen` with no spoil-by

### Requirement: Off-plan moves
A sweep job SHALL run every 15 minutes (every person's day boundary falls on a tick), SHALL judge slots that have ended before it moves anything, and SHALL move each fridge container that has no planned item, or whose planned item is no longer live (the item is on a past day and still planned, or is skipped or detached, or the day now has another day type), to the earliest later slot of the same slot name that has not ended, on or before its spoil-by day and not on a free day, where the day still passes the week checker, judged under the check scope rule in the week-approval capability, after the move, and never into a slot that already has logged intake or that the person skipped. A slot counts as skipped only when its latest item there was skipped by the person's own skip action; a slot vacated by a move, a day-type change or marking prepped is a target. A container whose old slot has not ended waits instead of moving, but only while the sweep would credit it with an unreceipted own-food entry that no other container has claimed or reserved. After each move the sweep SHALL start again from the earliest-spoiling container, because a move can make an earlier failure fit, and stop when a full pass moves nothing. Each move, with any lunch cancellation it causes, SHALL commit in one transaction. It MAY bump a slot holding a meal-kit meal (the meal stays on hand), and a container placed in the lunch slot of a lunch-order day SHALL set that day's budget use to `none` and cancel the day's live lunch intent through the order intent lifecycle's cancel row. It SHALL NOT bump that lunch when any lunch intent that day is placed, placing or uncertain, or when the day's lunch question was answered Yes, and SHALL NOT bump ordinary food or another container. When today has no chosen day type and the calendar is enabled but its answer is pending or unavailable, the sweep SHALL not move that person's containers in that run. A move SHALL NOT advance the week's revision and SHALL NOT need a new approval. When no slot fits on or before its spoil-by day, the container SHALL stay in the fridge unplaced and, unless its spoil-by day has passed, the system SHALL raise one `freeze_container` notice on the first sweep pass that finds it unfit, at any hour, naming the container and its spoil-by day, returning the open one on a job retry and closing it when the container is no longer an unplaced fridge container or its spoil-by day has passed, and answering Frozen SHALL freeze it; the Questions screen SHALL show a Frozen control for it. Agents SHALL be able to make the same moves through the container operations.

#### Scenario: Move to the next lunch
- **WHEN** Tuesday's container lost its slot and Wednesday is a lunch-order day whose lunch intent is `approved`
- **THEN** the container moves to Wednesday's lunch and Wednesday's lunch order is cancelled

#### Scenario: Bump a meal-kit dinner
- **WHEN** a dinner container lost its slot and Thursday's dinner holds a meal-kit meal
- **THEN** the container moves to Thursday's dinner and the meal-kit meal stays on hand

#### Scenario: Nothing fits before it spoils
- **WHEN** a container's spoil-by is tomorrow and every later lunch slot through tomorrow holds another container
- **THEN** a notice tells the person to freeze it and names its spoil-by day, and tapping Frozen on the Questions screen freezes it

#### Scenario: Answered Yes keeps the lunch order
- **WHEN** the person answered Yes to Wednesday's lunch question and a container lost its slot
- **THEN** Wednesday's lunch order and budget use stay as they are, and the container goes to a later slot

#### Scenario: Calendar not answered yet
- **WHEN** today has no chosen day type and the calendar's answer is pending
- **THEN** the sweep leaves that person's containers where they are until the next run

#### Scenario: Move would fail the day
- **WHEN** moving a container to Wednesday would put Wednesday over the kcal ceiling
- **THEN** Wednesday is skipped and the next fitting slot is tried
