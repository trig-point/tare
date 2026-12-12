## ADDED Requirements

### Requirement: Check scope
`check_week` and `submit_week` SHALL run the week checker and `lunch_order_missing` over the week's days from today onward that are not free, and SHALL run `order_too_early` over every grocery intent of the checked week that is not `cancelled` and whose order day is today or later, free day or not. Days before today SHALL NOT be judged. On today, a slot with logged intake SHALL count only that intake and SHALL NOT report `empty_slot`, and a slot with nothing logged SHALL count its items still `planned`; on every judged day, `eaten` and `skipped` items SHALL count nothing. Approval SHALL NOT run the checks, and no later change to an approved week SHALL run them except `check_week` when asked. The sweep SHALL use the week checker only to decide whether a slot fits a moved container; it SHALL NOT gate approval or orders. This is the only rule for which days a check covers; every other requirement that runs a check uses it.

#### Scenario: Submitting on the day before the week
- **WHEN** the agent submits next week on Saturday
- **THEN** all seven days of next week that are not free are judged

#### Scenario: Checking mid-week
- **WHEN** the agent runs `check_week` on Wednesday after an off-plan Monday
- **THEN** Monday and Tuesday are reported as not judged and only Wednesday onward can fail

#### Scenario: Ate three quarters today
- **WHEN** the person marked today's planned 600 kcal lunch as "ate 3/4" and the agent runs `check_week`
- **THEN** today's lunch counts the logged 450 kcal once

### Requirement: Submitting a week
An agent SHALL submit a draft or `changes_requested` week for approval with its revision. Submitting SHALL run the checks under the check scope rule and SHALL be rejected with their result when any judged day fails or any order check fails. Submitting SHALL run the checks and change the week's state in one transaction, and SHALL be rejected when the week's revision differs from the revision it was given. A passing submit SHALL record the limits it checked against, move the week to `submitted` and raise one `approve_week` question, "Approve this week?", superseding any open `approve_week` question for that week. An agent planning write to a `submitted` week, including an agent cancel of one of its order intents, SHALL move it back to `draft` and supersede its open question.

#### Scenario: Submit a passing week
- **WHEN** every judged day passes and the agent submits the week
- **THEN** the week is `submitted` and one open "Approve this week?" question exists for it

#### Scenario: Submit a failing week
- **WHEN** Thursday fails with `protein_short` and the agent submits the week
- **THEN** the submit is rejected with Thursday's result and no question is raised

#### Scenario: Fresh line ordered too early
- **WHEN** a fresh line fails with `order_too_early` and the agent submits the week
- **THEN** the submit is rejected with that reason and no question is raised

#### Scenario: Change, revise and resubmit
- **WHEN** the person answers Change with a note, the agent plans a slot in the `changes_requested` week and submits it again
- **THEN** the week is `submitted` with one new open question and the note is still readable

### Requirement: Approval record
Approving a `submitted` week SHALL, in one transaction, check that the week's revision is the one submitted, record an approval with that revision, the limits the submit checked against, the time and the order intents it covers, move each of those intents from `unapproved` to `approved`, and move the week to `approved`. Approval SHALL NOT run the week checker or the order checks again. Approval SHALL be idempotent by mutation id: a retry with the same mutation id SHALL return the first result. A stale revision SHALL reject the approval and leave the week unchanged. A week SHALL be approved at most once.

#### Scenario: Retry
- **WHEN** an approval is retried with the same mutation id
- **THEN** one approval exists and the retry returns it

#### Scenario: Week changed while the question was open
- **WHEN** an agent plans another slot in a submitted week after the question was raised and the person then answers Approve
- **THEN** the question was already superseded, the week is `draft`, and it needs a new submit

### Requirement: After approval
Once a week is approved, no change SHALL re-open its approval or raise an `approve_week` question: moving, freezing or discarding a container, swapping or replanning a meal, logging, cancelling an order intent, answering a toss-up lunch question, a driver's report, marking a batch prepped, changing a day's settings, and adding or changing an order intent. An order intent added or changed after approval SHALL need its own confirmation before it can be claimed, as the order intent lifecycle in the meal-plan-orders capability says. Intents the approval covered and that are not changed SHALL stay as they are. Meal changes after approval SHALL NOT be checked by any approval; an agent that replans an approved week SHALL run `check_week` itself.

#### Scenario: Container moved after approval
- **WHEN** a container moves from Tuesday's lunch to Wednesday's lunch in an approved week
- **THEN** the week stays approved and no question is raised

#### Scenario: New order after approval
- **WHEN** the agent adds a grocery order for Thursday to an approved week
- **THEN** the week stays approved, no "Approve this week?" question is raised, the Thursday order cannot be claimed until its cart is confirmed, and the other orders are unaffected

### Requirement: Approve-week question
The `approve_week` question kind SHALL accept Approve, or Change with a non-empty note of at most 500 characters. Approve SHALL record the approval through the approval record. Change SHALL store the note on the week and move it to `changes_requested`. The question SHALL be superseded when the week's revision changes after it was raised. The Questions screen SHALL show both answers and a note field for Change. Answers to `approve_week`, `recipe_draft`, `recipe_joined`, `order_lunch_today`, `confirm_order`, `order_over_limit` and `order_uncertain` SHALL be accepted only from the person's browser session and rejected with a stable error code from an agent or service token.

#### Scenario: Change with a note
- **WHEN** the person answers Change with "less rice on Monday"
- **THEN** the week is `changes_requested` with that note and the agent reads it from the week context

#### Scenario: Empty note
- **WHEN** the person answers Change with an empty note
- **THEN** the answer is rejected and the question stays open
