## ADDED Requirements

### Requirement: Submitting a week
An agent SHALL submit a draft or `changes_requested` week for approval with its revision. Submitting SHALL run the week checker and SHALL be rejected with the checker's result when any day that is not free fails. A passing submit SHALL move the week to `submitted` and raise one `approve_week` question, "Approve this week?", superseding any open `approve_week` question for that week.

#### Scenario: Submit a passing week
- **WHEN** every day that is not free passes and the agent submits the week
- **THEN** the week is `submitted` and one open "Approve this week?" question exists for it

#### Scenario: Submit a failing week
- **WHEN** Thursday fails with `protein_short` and the agent submits the week
- **THEN** the submit is rejected with Thursday's result and no question is raised

### Requirement: Approval record
Approving a week SHALL, in one transaction, check the week revision, run the checker again, record an approval with the approved revision, the limits checked against, the time, and a content hash of the week's order intents (days, purposes, payers, windows, delivery labels, lines and caps, plus each toss-up day's possible lunch with its payer, window and cap), and move the week to `approved`. Approval SHALL be idempotent by mutation id: a retry with the same mutation id SHALL return the first result. A stale revision or a failing checker SHALL reject the approval and leave the week unchanged.

#### Scenario: Retry
- **WHEN** an approval is retried with the same mutation id
- **THEN** one approval exists and the retry returns it

#### Scenario: Week changed while the question was open
- **WHEN** an agent plans another slot after the question was raised and the person then answers Approve
- **THEN** the approval is rejected as stale, the question is superseded, and the week needs a new submit

### Requirement: Approval covers orders only
After approval, moving, freezing or discarding a container, swapping a planned meal, cancelling an unplaced lunch order and marking a batch prepped SHALL NOT need a new approval. Adding an order intent or changing an approved intent's lines, payer, window or cap SHALL leave that intent unapproved until a new `approve_week` question is answered Approve; until then the driver SHALL NOT see it. Approved intents not touched by the change SHALL stay approved.

#### Scenario: Container moved after approval
- **WHEN** a container moves from Tuesday's lunch to Wednesday's lunch in an approved week
- **THEN** the week stays approved and no question is raised

#### Scenario: New order after approval
- **WHEN** the agent adds a grocery order for Thursday to an approved week
- **THEN** the Thursday order is unapproved, a new "Approve this week?" question is raised, and the other approved orders stay due

### Requirement: Approve-week question
The `approve_week` question kind SHALL accept Approve, or Change with a non-empty note of at most 500 characters. Approve SHALL record the approval through the approval record. Change SHALL store the note on the week and move it to `changes_requested`. The question SHALL be superseded when the week's revision changes after it was raised. The Questions screen SHALL show both answers and a note field for Change.

#### Scenario: Change with a note
- **WHEN** the person answers Change with "less rice on Monday"
- **THEN** the week is `changes_requested` with that note and the agent reads it from the week context

#### Scenario: Empty note
- **WHEN** the person answers Change with an empty note
- **THEN** the answer is rejected and the question stays open
