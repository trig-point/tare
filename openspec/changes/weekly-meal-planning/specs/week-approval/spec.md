## ADDED Requirements

### Requirement: Check scope
Every check of a week (`check_week`, `submit_week`, initial approval and re-approval) SHALL run the week checker and `lunch_order_missing` over the week's days from today onward that are not free, and SHALL run `order_too_early` over every grocery intent that is not `cancelled` and whose order day is today or later, free day or not. Days before today SHALL be frozen: they SHALL NOT be judged and SHALL never fail a check or an approval. On today, a slot whose window has ended with intake logged in it SHALL count that intake and nothing planned, and SHALL NOT report `empty_slot`; a slot whose window has ended with nothing logged SHALL count its planned items; an open slot SHALL count its logged intake plus its items still `planned`. On every judged day, `eaten` and `skipped` items SHALL count nothing, because an eaten item's intake is already counted. Logged intake with incomplete nutrition SHALL count its known values and SHALL be reported as `incomplete_intake`, which SHALL NOT fail the day. This is the only rule for which days a check covers; every other requirement that runs a check uses it.

#### Scenario: Off-plan Monday, re-approval on Wednesday
- **WHEN** the person ate off plan on Monday so Monday's lunch item was skipped and Monday would be protein short, and on Wednesday the agent adds a grocery order to the approved week
- **THEN** Monday is not judged, and the person's Approve on the new "Approve this week?" question records the approval if Wednesday through the end of the week pass

#### Scenario: Submitting on the day before the week
- **WHEN** the agent submits next week on Saturday
- **THEN** all seven days of next week that are not free are judged

#### Scenario: Lunch logged late
- **WHEN** today's lunch window has ended with nothing logged and the planned container still planned, and the agent adds a grocery order
- **THEN** today's lunch counts the planned container and the re-approval is not blocked by it

#### Scenario: Ate three quarters today
- **WHEN** the person marked today's planned 600 kcal lunch as "ate 3/4" in its open window
- **THEN** today's lunch counts the logged 450 kcal once

#### Scenario: Ended slot today
- **WHEN** today's lunch window has ended with a logged 640 kcal, 52 g protein lunch in place of the planned container
- **THEN** today's lunch counts 640 kcal and 52 g protein and reports no `empty_slot`

### Requirement: Submitting a week
An agent SHALL submit a draft or `changes_requested` week for approval with its planning revision. Submitting SHALL run the checks under the check scope rule and SHALL be rejected with their result when any judged day fails or any order check fails. A passing submit SHALL move the week to `submitted` and raise one `approve_week` question, "Approve this week?", superseding any open `approve_week` question for that week. An agent planning write to a `submitted` week SHALL move it back to `draft` and supersede its open question.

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
Approving a week SHALL, in one transaction, check the revisions, run the checks under the check scope rule, record an approval with the approved revisions, the limits checked against, the time, and a content hash of the week's order intents (days, purposes, payers, windows, delivery labels, lines and caps, plus each toss-up day's possible lunch with its payer, window and cap), move each covered `unapproved` intent to `approved`, and move the week to `approved`. A `submitted` week SHALL be approved against its planning revision and its order revision; an `approved` week being re-approved for changed intents SHALL be checked against its order revision only. Approval SHALL be idempotent by mutation id: a retry with the same mutation id SHALL return the first result. A stale revision or a failing check SHALL reject the approval and leave the week unchanged.

#### Scenario: Retry
- **WHEN** an approval is retried with the same mutation id
- **THEN** one approval exists and the retry returns it

#### Scenario: Week changed while the question was open
- **WHEN** an agent plans another slot in a submitted week after the question was raised and the person then answers Approve
- **THEN** the question was already superseded, the week is `draft`, and it needs a new submit

### Requirement: Approval covers orders only
After approval, moving, freezing or discarding a container, swapping or replanning a meal, cancelling an order intent, answering a toss-up lunch question, a driver's report and marking a batch prepped SHALL NOT need a new approval and SHALL NOT supersede an open `approve_week` question. Adding an order intent, changing an intent, setting a day's budget use to `lunch` or `toss_up`, or changing such a day's payer, window or estimated lunch total SHALL leave the week `approved`, leave that intent or day's lunch unapproved, and raise one `approve_week` question for what is unapproved; until it is answered Approve the driver SHALL NOT see it. Approved intents not touched by the change SHALL stay approved and due.

#### Scenario: Container moved after approval
- **WHEN** a container moves from Tuesday's lunch to Wednesday's lunch in an approved week
- **THEN** the week stays approved and no question is raised or superseded

#### Scenario: New order after approval
- **WHEN** the agent adds a grocery order for Thursday to an approved week
- **THEN** the week stays approved, the Thursday order is unapproved, a new "Approve this week?" question is raised, and the other approved orders stay due

### Requirement: Approve-week question
The `approve_week` question kind SHALL accept Approve, or Change with a non-empty note of at most 500 characters. Approve SHALL record the approval through the approval record. Change on a `submitted` week SHALL store the note on the week and move it to `changes_requested`; Change on a re-approval question SHALL store the note, keep the week `approved`, and leave the changed intents unapproved while untouched intents stay approved and due. A question for a `submitted` week SHALL be superseded when the week's planning revision or order revision changes after it was raised; a re-approval question SHALL be superseded only when the order revision changes. The Questions screen SHALL show both answers and a note field for Change.

#### Scenario: Change with a note
- **WHEN** the person answers Change with "less rice on Monday"
- **THEN** the week is `changes_requested` with that note and the agent reads it from the week context

#### Scenario: Change on a re-approval
- **WHEN** the person answers Change on the re-approval question for a new Thursday order
- **THEN** the week stays `approved`, the Thursday order stays unapproved, and the other approved orders stay due

#### Scenario: Empty note
- **WHEN** the person answers Change with an empty note
- **THEN** the answer is rejected and the question stays open
