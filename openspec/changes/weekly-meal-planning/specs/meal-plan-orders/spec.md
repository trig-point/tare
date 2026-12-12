## ADDED Requirements

### Requirement: Payers and spending limits
Plan settings SHALL hold named payers, each with an amount per day in cents (or none for an uncapped personal card), the weekdays it can spend on, one or more local spending windows, a delivery label (`work` or `home`), and the channels it can buy (`groceries`, `lunch` or both). Unspent amounts SHALL NOT carry over to another day. Settings SHALL also hold the out-of-pocket overage cap in cents (example 500), the tip rule as a percent of the subtotal, and `auto_order`, which SHALL default to off. Tare SHALL store labels only, never a street address, card number or vendor credential. Invalid windows, unknown weekdays and negative amounts SHALL be rejected with a stable error code.

#### Scenario: A work budget
- **WHEN** a made-up person saves a work payer of $30 per day, Monday to Friday, windows 10:00 to 11:30 and 14:00 to 16:00, delivered to `work`, for groceries and lunch
- **THEN** the payer is saved and `auto_order` remains off

#### Scenario: Weekend spending
- **WHEN** a grocery intent on a Saturday names the work payer
- **THEN** it is rejected because the payer cannot spend on Saturday

### Requirement: Order intents and shelf-life timing
An agent SHALL write a week's order intents through owner-only operations with the week revision. Each intent SHALL have a day, a purpose (`groceries` or `lunch`), a payer allowed that weekday and channel, a window inside the payer's windows, the payer's delivery label, an estimated total in cents, a cap equal to the payer's daily amount plus the overage cap, and for groceries 1 to 60 lines. Each line SHALL have a name, a quantity text, an estimated price in cents and a freshness class: `staple`, `frozen`, or `fresh` with an expected keep in days and an optional freeze-on-arrival flag. A day's intents for one payer SHALL NOT exceed that payer's daily amount in estimated totals. The week checker SHALL reject a `fresh` line whose order day plus its keep falls before the prep day it feeds, unless it is marked freeze on arrival. Delivered groceries SHALL continue to enter the pantry through `record_grocery_order`.

#### Scenario: Chicken ordered too early
- **WHEN** raw chicken with a 2-day keep is ordered on Tuesday for a Sunday prep
- **THEN** the week fails the order timing check unless the line is marked freeze on arrival

#### Scenario: Staples any day
- **WHEN** dry rice is ordered on Monday for a Sunday prep
- **THEN** the line passes the timing check

#### Scenario: Over the day's budget
- **WHEN** two intents on the same weekday for the work payer estimate $18 and $16 against a $30 budget
- **THEN** the second write is rejected

### Requirement: Weekday budget use and the lunch question
Each weekday SHALL record how its budget is used: `groceries`, `lunch`, `toss_up` or `none`. On a toss-up day, a job SHALL raise one `order_lunch_today` question, "Order lunch today? It fits the plan.", when the first lunch-channel window of that day's payer opens. Yes SHALL create a lunch order intent for that day, covered by the week's approval of that day's possible lunch, and unlink the planned lunch container so the sweep moves it. No SHALL keep the planned lunch. The question SHALL be superseded when the last lunch window closes. No question SHALL be raised on a free day or a day whose week is not approved.

#### Scenario: Toss-up morning
- **WHEN** Wednesday is a toss-up day and the work payer's first window opens at 10:00
- **THEN** one "Order lunch today? It fits the plan." question is raised at 10:00

#### Scenario: Yes to lunch
- **WHEN** the person answers Yes
- **THEN** a lunch intent exists for Wednesday, and the prepped lunch container is unplaced for the sweep

#### Scenario: Window closes
- **WHEN** the question is still open after the last window closes
- **THEN** it is superseded and the planned lunch stays

### Requirement: Driver contract
Tare SHALL expose owner-scoped operations for a private driver, callable by agent tokens: list due orders, claim an order, and report an order's result. An intent SHALL be due when its week is approved, it is covered by the approval's content hash, the current time is inside its window, its payer allows today, and either it is a grocery intent and `auto_order` is on, or the person confirmed its exact cart. Claiming SHALL move a due intent to `placing` with a mutation id and return its lines, payer label, delivery label, cap and tip rule; a retry with the same mutation id SHALL return the same claim, and any other claim of a `placing` intent SHALL be rejected. The driver SHALL report `placed` with the total, out-of-pocket amount and an external order id, or `failed` with a reason, or `over_limit` with the proposed cart and a reason. An intent still `placing` after its window closes SHALL become `uncertain` and SHALL NOT be handed out again until the person resolves it as placed, not placed, or abandoned. Tare SHALL NOT place orders itself.

#### Scenario: Auto-order off
- **WHEN** `auto_order` is off and an approved grocery intent's window is open
- **THEN** the intent is not due until the person confirms its cart

#### Scenario: Claim twice
- **WHEN** a second driver run claims an intent already `placing` with a new mutation id
- **THEN** the claim is rejected and the intent stays with the first claim

#### Scenario: Lost result
- **WHEN** a claimed intent has no result when its window closes
- **THEN** it becomes `uncertain` and is not listed as due

#### Scenario: Unapproved intent
- **WHEN** an intent was added after the week's approval
- **THEN** it is not listed as due

### Requirement: Confirm each lunch and ask over the limit
When a driver reports the exact cart for a lunch intent, or for a grocery intent while `auto_order` is off, Tare SHALL raise one `confirm_order` question showing the items, total, tip and delivery label; Yes SHALL make that cart claimable and No SHALL cancel the intent. When a driver reports `over_limit`, or a cart whose out-of-pocket amount passes the overage cap, Tare SHALL raise one `order_over_limit` question with the reason; Approve once SHALL make that exact cart claimable and Skip SHALL cancel the intent. A confirmed or approved cart that changes SHALL need a new answer.

#### Scenario: Confirm a lunch
- **WHEN** the driver reports a lunch cart of $27.40 with a $2 tip for a $30 budget
- **THEN** a confirm question is raised and the intent is claimable only after Yes

#### Scenario: A great deal over the cap
- **WHEN** the driver reports a $41 grocery cart against a $30 budget and a $5 overage cap, with the reason "bulk chicken at half price"
- **THEN** an over-limit question is raised and nothing is placed until Approve once
