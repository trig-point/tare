## ADDED Requirements

### Requirement: Submitting a week
An agent SHALL submit a draft or `changes_requested` week for approval with its planning revision. Submitting SHALL run the week checker and the order checks and SHALL be rejected with their result when any day that is not free fails or any order check fails. A passing submit SHALL move the week to `submitted` and raise one `approve_week` question, "Approve this week?", superseding any open `approve_week` question for that week. An agent planning write to a `submitted` week SHALL move it back to `draft` and supersede its open question.

#### Scenario: Submit a passing week
- **WHEN** every day that is not free passes and the agent submits the week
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
Approving a week SHALL, in one transaction, check the revisions, run the week checker and the order checks again, record an approval with the approved revisions, the limits checked against, the time, and a content hash of the week's order intents (days, purposes, payers, windows, delivery labels, lines and caps, plus each toss-up day's possible lunch with its payer, window and cap), mark each covered intent approved, and move the week to `approved`. A `submitted` week SHALL be approved against its planning revision and its order revision; an `approved` week being re-approved for changed intents SHALL be checked against its order revision only. Approval SHALL be idempotent by mutation id: a retry with the same mutation id SHALL return the first result. A stale revision or a failing check SHALL reject the approval and leave the week unchanged.

#### Scenario: Retry
- **WHEN** an approval is retried with the same mutation id
- **THEN** one approval exists and the retry returns it

#### Scenario: Week changed while the question was open
- **WHEN** an agent plans another slot in a submitted week after the question was raised and the person then answers Approve
- **THEN** the question was already superseded, the week is `draft`, and it needs a new submit

### Requirement: Approval covers orders only
After approval, moving, freezing or discarding a container, swapping or replanning a meal, cancelling an unplaced lunch order and marking a batch prepped SHALL NOT need a new approval and SHALL NOT supersede an open `approve_week` question. Adding an order intent or changing an approved intent's lines, payer, window or cap SHALL leave the week `approved`, leave that intent unapproved, and raise one `approve_week` question for the unapproved intents; until it is answered Approve the driver SHALL NOT see them. Approved intents not touched by the change SHALL stay approved and due.

#### Scenario: Container moved after approval
- **WHEN** a container moves from Tuesday's lunch to Wednesday's lunch in an approved week
- **THEN** the week stays approved and no question is raised or superseded

#### Scenario: New order after approval
- **WHEN** the agent adds a grocery order for Thursday to an approved week
- **THEN** the week stays approved, the Thursday order is unapproved, a new "Approve this week?" question is raised, and the other approved orders stay due

### Requirement: Approve-week question
The `approve_week` question kind SHALL accept Approve, or Change with a non-empty note of at most 500 characters. Approve SHALL record the approval through the approval record. Change on a `submitted` week SHALL store the note on the week and move it to `changes_requested`; Change on a re-approval question SHALL store the note and leave the changed intents unapproved. A question for a `submitted` week SHALL be superseded when the week's planning revision or order revision changes after it was raised; a re-approval question SHALL be superseded only when the order revision changes. The Questions screen SHALL show both answers and a note field for Change.

#### Scenario: Change with a note
- **WHEN** the person answers Change with "less rice on Monday"
- **THEN** the week is `changes_requested` with that note and the agent reads it from the week context

#### Scenario: Empty note
- **WHEN** the person answers Change with an empty note
- **THEN** the answer is rejected and the question stays open
