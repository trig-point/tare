## ADDED Requirements

### Requirement: Payers and spending limits
Plan settings SHALL hold named payers, each with an amount per day in cents (or none for an uncapped personal card), the weekdays it can spend on, one or more local spending windows, a delivery label (`work` or `home`), and the channels it can buy (`groceries`, `lunch` or both). Unspent amounts SHALL NOT carry over to another day. Settings SHALL also hold the out-of-pocket overage cap in cents (example 400), the tip rule as a percent of the subtotal, and `auto_order`, which SHALL default to off. A week day whose budget use is `lunch` or `toss_up` SHALL store the payer and window its lunch uses; the payer SHALL allow that weekday and the `lunch` channel. In an approved week, changing a `lunch` or `toss_up` day's payer or window SHALL count as an order change: it SHALL advance the week's order revision and raise re-approval as an intent change does. Tare SHALL store labels only, never a street address, card number or vendor credential. Invalid windows, unknown weekdays and negative amounts SHALL be rejected with a stable error code.

#### Scenario: A work budget
- **WHEN** a made-up person saves a work payer of $25 per day, Monday to Friday, windows 10:00 to 11:30 and 14:00 to 16:00, delivered to `work`, for groceries and lunch
- **THEN** the payer is saved and `auto_order` remains off

#### Scenario: Weekend spending
- **WHEN** a grocery intent on a Saturday names the work payer
- **THEN** it is rejected because the payer cannot spend on Saturday

#### Scenario: Toss-up day without a lunch payer
- **WHEN** a day is set to `toss_up` with a payer that cannot buy lunch
- **THEN** the write is rejected and the day is unchanged

#### Scenario: Toss-up payer changed after approval
- **WHEN** the agent changes an approved week's Wednesday toss-up payer to another payer
- **THEN** the order revision advances and an "Approve this week?" question is raised for that change

### Requirement: Order intents and shelf-life timing
An agent SHALL write a week's order intents through owner-only operations with the week's planning revision. Each intent SHALL have a day, a purpose (`groceries` or `lunch`), a payer allowed that weekday and channel, one window inside the payer's windows (for a lunch intent, the day's stored window), the payer's delivery label, an estimated total in cents, a cap equal to the payer's daily amount plus the overage cap, and for groceries 1 to 60 lines. A grocery intent SHALL belong to the week that contains its order day, and each of its lines SHALL feed the first prep day after that order day. Each line SHALL have a name, a quantity text, an estimated price in cents and a freshness class: `staple`, `frozen`, or `fresh` with an expected keep in days and an optional freeze-on-arrival flag. A day's intents for one payer SHALL NOT exceed that payer's daily amount in estimated totals. The order checks SHALL fail a `fresh` line whose order day plus its keep falls before the prep day it feeds, unless it is marked freeze on arrival, with reason `order_too_early`, and SHALL fail a `lunch` day that is not free and has no lunch intent with reason `lunch_order_missing`. The order checks SHALL run wherever the week checker runs and SHALL judge only the days that the check scope rule in the week-approval capability covers. Delivered groceries SHALL continue to enter the pantry through `record_grocery_order`.

#### Scenario: Chicken ordered too early
- **WHEN** raw chicken with a 2-day keep is ordered on Tuesday for the next Sunday prep
- **THEN** `check_week` reports `order_too_early` for that line unless it is marked freeze on arrival

#### Scenario: Staples any day
- **WHEN** dry rice is ordered on Monday for the next Sunday prep
- **THEN** the line passes the timing check

#### Scenario: Over the day's budget
- **WHEN** two intents on the same weekday for the work payer estimate $14 and $13 against a $25 budget
- **THEN** the second write is rejected

#### Scenario: Lunch day with no order
- **WHEN** Thursday's budget use is `lunch` and the week has no lunch intent for Thursday
- **THEN** `check_week` fails Thursday with `lunch_order_missing`

#### Scenario: Free lunch day
- **WHEN** Thursday's budget use is `lunch`, Thursday is marked free, and there is no lunch intent
- **THEN** `check_week` reports no `lunch_order_missing` for Thursday

### Requirement: Remaining budget and out-of-pocket amount
For a payer and day, the remaining budget SHALL be the payer's daily amount minus the stored cart totals of that payer's same-day intents in `placing` or `uncertain` and the placed totals of those in `placed`. A cart's out-of-pocket amount SHALL be its total minus the remaining budget, or zero when the total is within it. A cart's allowance SHALL be the overage cap, or, when an `order_over_limit` question approved that exact cart, the larger of the cap and the out-of-pocket amount it approved. A cart SHALL be within limits when its out-of-pocket amount does not exceed its allowance, and over the limit when it exceeds it. An uncapped payer SHALL have no daily amount, so its carts SHALL always be within limits. The intent being evaluated SHALL NOT count against its own remaining budget.

#### Scenario: Small overage needs no ask
- **WHEN** the work payer's first intent today was placed at $22 and the driver reports a $6 cart for a second intent
- **THEN** $3 is left, the $3 out-of-pocket amount does not exceed the $4 cap, and the cart is within limits

#### Scenario: Two carts on one day
- **WHEN** the work payer's first intent today was placed at $22 and the driver reports a $9 cart for a second intent
- **THEN** the $6 out-of-pocket amount exceeds the $4 cap and the cart is over the limit

#### Scenario: Uncertain checkout holds its budget
- **WHEN** the first intent's $22 checkout is `uncertain` and the driver reports a $9 cart for a second intent
- **THEN** the remaining budget is $3 and the cart is over the limit

### Requirement: Order intent lifecycle
Each order intent SHALL be in exactly one state: `unapproved`, `approved` (it needs a cart), `awaiting_confirm`, `claimable`, `placing`, `placed`, `failed`, `uncertain` or `cancelled`; `placed`, `failed` and `cancelled` SHALL be terminal. An intent SHALL move only as the transition table below allows, and any other event in a state SHALL be rejected with a stable error code. A cart SHALL need confirmation when the intent is for lunch, or for groceries while `auto_order` is off. Opening a question SHALL supersede any open `confirm_order` or `order_over_limit` question for that intent, and leaving `awaiting_confirm` SHALL supersede its open question. Only an agent adding or changing an intent, and an approved week's lunch or toss-up day payer or window change, SHALL advance the week's order revision; no other row of the table SHALL advance it. Each window below is the intent's own window.

| State | Event | Actor | Guard | Next state | Question raised | Order revision |
| --- | --- | --- | --- | --- | --- | --- |
| (none) | add intent | agent | payer, window and day budget rules hold | `unapproved` | `approve_week` if the week is approved | advanced |
| (none) | toss-up Yes | person | approved week; the stored toss-up approval covers the day's payer and window | `approved` | none | not advanced |
| `unapproved` | approval covering it | person | the approval record's checks pass | `approved` | none | not advanced |
| `unapproved`, `approved`, `awaiting_confirm` | change intent | agent | the payer, window and day budget rules hold | `unapproved` | `approve_week` if the week is approved | advanced |
| `unapproved`, `approved`, `awaiting_confirm`, `claimable` | cancel | agent, or the sweep bumping its lunch day | none | `cancelled` | none | not advanced |
| `approved`, `awaiting_confirm`, `claimable` | report cart | driver | the window is open; the cart is over the limit | `awaiting_confirm` | `order_over_limit` | not advanced |
| `approved`, `awaiting_confirm`, `claimable` | report cart | driver | the window is open; within limits; needs confirmation | `awaiting_confirm` | `confirm_order` | not advanced |
| `approved`, `awaiting_confirm`, `claimable` | report cart | driver | the window is open; within limits; no confirmation needed | `claimable` | none | not advanced |
| `awaiting_confirm` | Yes on `confirm_order` | person | the cart is still within limits | `claimable` | none | not advanced |
| `awaiting_confirm` | Yes on `confirm_order` | person | the cart is now over the limit | `awaiting_confirm` | `order_over_limit` | not advanced |
| `awaiting_confirm` | Approve once on `order_over_limit` | person | none; records the cart's out-of-pocket amount as its allowance | `claimable` | none | not advanced |
| `awaiting_confirm` | No on `confirm_order`, or Skip on `order_over_limit` | person | none | `cancelled` | none | not advanced |
| `claimable` | claim | driver | the window is open; the cart is within limits | `placing` | none | not advanced |
| `claimable` | claim | driver | the window is open; the cart is now over the limit | `awaiting_confirm` | `order_over_limit` | not advanced |
| `placing` | report `placed` | driver | none | `placed` | none | not advanced |
| `placing` | report `failed` | driver | the window is open | `approved` (cart cleared, reason kept) | none | not advanced |
| `placing` | report `failed` | driver | the window has closed | `failed` | none | not advanced |
| `placing` | report `cart_changed` with the checkout cart | driver | the window is open | as for report cart, with the checkout cart | as for report cart | not advanced |
| `placing` | window closes with no result | job | none | `uncertain` | none | not advanced |
| `unapproved`, `approved`, `awaiting_confirm`, `claimable` | window closes | job | none | `cancelled` | none | not advanced |
| `uncertain` | resolve as placed, with the total | person | none | `placed` | none | not advanced |
| `uncertain` | resolve as not placed | person | none | `failed` | none | not advanced |
| `uncertain` | resolve as abandoned | person | none | `cancelled` | none | not advanced |

#### Scenario: Placed without asking
- **WHEN** `auto_order` is on, an approved grocery intent's window is open, and the driver reports a cart within limits, claims it and reports `placed`
- **THEN** the intent moves `approved`, `claimable`, `placing`, `placed` and no question is raised

#### Scenario: Confirmed lunch is placed
- **WHEN** the driver reports a lunch cart of $20.40 with a $2 tip against a $25 budget, the person taps Yes, and the driver claims it and reports `placed`
- **THEN** a `confirm_order` question was raised, and the intent ends `placed`

#### Scenario: Great deal approved once
- **WHEN** the driver reports a $36 grocery cart against a $25 budget and a $4 overage cap with the reason "bulk chicken at half price", the person taps Approve once, nothing else is spent that day, and the driver claims it
- **THEN** the intent moves to `placing` on that claim with no new question

#### Scenario: Approved great deal after other spending
- **WHEN** the person approved the $36 cart once with an $11 out-of-pocket amount, and another $10 intent for the same payer is placed before the claim
- **THEN** the out-of-pocket amount is now $21, the claim moves the intent to `awaiting_confirm`, and a new `order_over_limit` question is raised

#### Scenario: Lunch declined
- **WHEN** the person taps No on a `confirm_order` question
- **THEN** the intent is `cancelled`

#### Scenario: Failed with time left
- **WHEN** the driver reports `failed` at 10:40 for an intent whose window is 10:00 to 11:30
- **THEN** the intent is `approved` again with the failure reason and needs a new cart

#### Scenario: Failed after the window
- **WHEN** a `failed` report arrives after the intent's window closed
- **THEN** the intent is `failed`

#### Scenario: Lost result resolved
- **WHEN** a claimed intent has no result when its window closes, and the person later resolves it as placed with a $19 total
- **THEN** it was `uncertain` and not listed as due, and it ends `placed` with $19 counted against that day's budget

#### Scenario: Window closes before a cart
- **WHEN** an approved intent has no cart when its window closes
- **THEN** it is `cancelled`

#### Scenario: Agent edit of a placing intent
- **WHEN** the agent changes the lines of an intent that is `placing`
- **THEN** the change is rejected and the intent is unchanged

### Requirement: Weekday budget use and the lunch question
Each weekday SHALL record how its budget is used: `groceries`, `lunch`, `toss_up` or `none`. On a toss-up day, a job SHALL raise one `order_lunch_today` question, "Order lunch today? It fits the plan.", when the day's stored lunch window opens. Yes SHALL create a lunch order intent for that day with the day's stored payer and window, as the toss-up Yes row of the order intent lifecycle, and unlink the planned lunch container so the sweep moves it. No SHALL keep the planned lunch. The question SHALL be superseded when the day's stored lunch window closes. No question SHALL be raised on a free day or a day whose week is not approved. The Questions screen SHALL show Yes and No controls for it.

#### Scenario: Toss-up morning
- **WHEN** Wednesday is a toss-up day whose stored lunch window opens at 10:00
- **THEN** one "Order lunch today? It fits the plan." question is raised at 10:00

#### Scenario: Yes to lunch
- **WHEN** the person taps Yes on the Questions screen
- **THEN** an approved lunch intent exists for Wednesday without a new approval, and the prepped lunch container is unplaced for the sweep

#### Scenario: Free day
- **WHEN** a toss-up day is marked free
- **THEN** no lunch question is raised that day

#### Scenario: Window closes
- **WHEN** the question is still open after the day's stored lunch window closes
- **THEN** it is superseded and the planned lunch stays

### Requirement: Driver contract
Tare SHALL expose owner-scoped operations for a private driver, callable by agent tokens: list due orders, report a cart, claim an order, and report an order's result. The due list SHALL hold intents in `approved` or `claimable` whose own window is open now and whose payer allows today, marked `needs_cart` or `claimable`. Reporting a cart SHALL store the exact cart (items, subtotal, tip, total) and move the intent as the order intent lifecycle's report cart rows say. A claim SHALL carry a mutation id, follow the lifecycle's claim rows, and on success return the cart, payer label, delivery label and tip rule; a retry with the same mutation id SHALL return the same claim, and any other claim of a `placing` intent SHALL be rejected. The driver SHALL report `placed` with the total, out-of-pocket amount and an external order id, `failed` with a reason, or `cart_changed` with the checkout cart. A job SHALL apply the lifecycle's window-close rows when each intent's window closes, superseding any open question for a cancelled intent. The person SHALL resolve `uncertain` intents through an owner operation. Tare SHALL NOT place orders itself.

#### Scenario: Cart before claim
- **WHEN** the driver lists due orders and an approved lunch intent has no cart
- **THEN** it is listed as `needs_cart`, and reporting a cart does not move it to `placing`

#### Scenario: Claim twice
- **WHEN** a second driver run claims an intent already `placing` with a new mutation id
- **THEN** the claim is rejected and the intent stays with the first claim

#### Scenario: Unapproved intent
- **WHEN** an intent was added after the week's approval
- **THEN** it is not listed as due

### Requirement: Confirm each lunch and ask over the limit
The `confirm_order` question SHALL show the cart's items, total, tip and delivery label and accept Yes or No. The `order_over_limit` question SHALL show the cart, its out-of-pocket amount and the driver's reason and accept Approve once or Skip. Both SHALL be raised and answered only as the order intent lifecycle says, and a cart reported again with any change SHALL need a new answer. The Questions screen SHALL show the answer controls for both kinds.

#### Scenario: Changed cart
- **WHEN** the person approved a cart once and the driver then reports a different cart for that intent
- **THEN** the approval does not carry over and the new cart is judged with the overage cap as its allowance
