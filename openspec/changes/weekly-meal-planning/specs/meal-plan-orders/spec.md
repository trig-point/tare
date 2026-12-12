## ADDED Requirements

### Requirement: Payers and spending limits
Plan settings SHALL hold named payers, each with an amount per day in cents (or none for an uncapped personal card), the weekdays it can spend on, one or more local spending windows, a delivery label (`work` or `home`), and the channels it can buy (`groceries`, `lunch` or both). Unspent amounts SHALL NOT carry over to another day. Settings SHALL also hold the out-of-pocket overage cap in cents (example 400), the tip rule as a percent of the subtotal, and `auto_order`, which SHALL default to off. A week day whose budget use is `lunch` or `toss_up` SHALL store the payer and window its lunch uses; the payer SHALL allow that weekday and the `lunch` channel. Tare SHALL store labels only, never a street address, card number or vendor credential. Invalid windows, unknown weekdays and negative amounts SHALL be rejected with a stable error code.

#### Scenario: A work budget
- **WHEN** a made-up person saves a work payer of $25 per day, Monday to Friday, windows 10:00 to 11:30 and 14:00 to 16:00, delivered to `work`, for groceries and lunch
- **THEN** the payer is saved and `auto_order` remains off

#### Scenario: Weekend spending
- **WHEN** a grocery intent on a Saturday names the work payer
- **THEN** it is rejected because the payer cannot spend on Saturday

#### Scenario: Toss-up day without a lunch payer
- **WHEN** a day is set to `toss_up` with a payer that cannot buy lunch
- **THEN** the write is rejected and the day is unchanged

### Requirement: Order intents and shelf-life timing
An agent SHALL write a week's order intents through owner-only operations with the week's planning revision. Each intent SHALL have a day, a purpose (`groceries` or `lunch`), a payer allowed that weekday and channel, a window inside the payer's windows, the payer's delivery label, an estimated total in cents, a cap equal to the payer's daily amount plus the overage cap, and for groceries 1 to 60 lines. A grocery intent SHALL belong to the week that contains its order day, and each of its lines SHALL feed the first prep day after that order day. Each line SHALL have a name, a quantity text, an estimated price in cents and a freshness class: `staple`, `frozen`, or `fresh` with an expected keep in days and an optional freeze-on-arrival flag. A day's intents for one payer SHALL NOT exceed that payer's daily amount in estimated totals. The order checks SHALL fail a `fresh` line whose order day plus its keep falls before the prep day it feeds, unless it is marked freeze on arrival, with reason `order_too_early`, and SHALL fail a `lunch` day that has no lunch intent with reason `lunch_order_missing`. `check_week`, `submit_week` and approval SHALL run the order checks with the week checker. Delivered groceries SHALL continue to enter the pantry through `record_grocery_order`.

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

### Requirement: Order intent states
Each order intent SHALL be in one state: `unapproved`, `approved`, `awaiting_confirm`, `claimable`, `placing`, `placed`, `failed`, `uncertain` or `cancelled`. A new or changed intent SHALL be `unapproved`; approval SHALL move it to `approved`. A reported cart SHALL move `approved` to `awaiting_confirm`, or to `claimable` for a grocery cart within limits while `auto_order` is on. Yes or Approve once SHALL move `awaiting_confirm` to `claimable`; No or Skip SHALL move it to `cancelled`. A claim SHALL move `claimable` to `placing`. A `placed` result SHALL move `placing` to `placed`. A `failed` result SHALL move `placing` back to `approved` with its reason while a window of that day remains, and to `failed` otherwise. An `over_limit` result SHALL move `placing` to `awaiting_confirm` with the over-limit question. An intent still `placing` when its window closes SHALL become `uncertain`, and the person SHALL resolve it as placed (`placed`), not placed (`approved` while a window remains, otherwise `failed`) or abandoned (`cancelled`). An intent not yet `placing` SHALL become `cancelled` when its last window closes, when the sweep bumps its lunch day, or when the agent cancels it. Any other transition SHALL be rejected with a stable error code.

#### Scenario: Failed with time left
- **WHEN** the driver reports `failed` at 10:40 and the payer's afternoon window is still to come
- **THEN** the intent is `approved` again with the failure reason and needs a new cart

#### Scenario: Window closes before placing
- **WHEN** an approved intent has no cart when its last window closes
- **THEN** it is `cancelled`

### Requirement: Weekday budget use and the lunch question
Each weekday SHALL record how its budget is used: `groceries`, `lunch`, `toss_up` or `none`. On a toss-up day, a job SHALL raise one `order_lunch_today` question, "Order lunch today? It fits the plan.", when the first window of the payer stored on that day opens. Yes SHALL create a lunch order intent for that day, covered by the week's approval of that day's possible lunch, and unlink the planned lunch container so the sweep moves it. No SHALL keep the planned lunch. The question SHALL be superseded when the last lunch window closes. No question SHALL be raised on a free day or a day whose week is not approved. The Questions screen SHALL show Yes and No controls for it.

#### Scenario: Toss-up morning
- **WHEN** Wednesday is a toss-up day and the payer stored on it has its first window open at 10:00
- **THEN** one "Order lunch today? It fits the plan." question is raised at 10:00

#### Scenario: Yes to lunch
- **WHEN** the person taps Yes on the Questions screen
- **THEN** an approved lunch intent exists for Wednesday, and the prepped lunch container is unplaced for the sweep

#### Scenario: Free day
- **WHEN** a toss-up day is marked free
- **THEN** no lunch question is raised that day

#### Scenario: Window closes
- **WHEN** the question is still open after the last window closes
- **THEN** it is superseded and the planned lunch stays

### Requirement: Driver contract
Tare SHALL expose owner-scoped operations for a private driver, callable by agent tokens: list due orders, report a cart, claim an order, and report an order's result. The due list SHALL hold intents covered by the week's approval whose window is open now and whose payer allows today, each marked `needs_cart` (state `approved`) or `claimable`. Reporting a cart SHALL store the exact cart (items, subtotal, tip, total, out-of-pocket amount) for an `approved` intent without entering `placing`, and SHALL move it to `awaiting_confirm` or `claimable` as the intent states require; a cart whose total passes the intent's cap or the day's remaining payer budget SHALL go to `awaiting_confirm` with the over-limit question. Claiming SHALL check the stored cart again against the day's remaining payer budget after `placed` and `placing` intents, SHALL move a `claimable` intent within that budget to `placing` with a mutation id, and SHALL route an intent over it to `awaiting_confirm` with the over-limit question. A claim SHALL return the cart, payer label, delivery label, cap and tip rule; a retry with the same mutation id SHALL return the same claim, and any other claim of a `placing` intent SHALL be rejected. The driver SHALL report `placed` with the total, out-of-pocket amount and an external order id, `failed` with a reason, or `over_limit` with the checkout cart and a reason. A job SHALL turn intents still `placing` after their window `uncertain`. Tare SHALL NOT place orders itself.

#### Scenario: Auto-order off
- **WHEN** `auto_order` is off and the driver reports a grocery cart within limits for an approved intent
- **THEN** the intent is `awaiting_confirm` and is listed as claimable only after the person confirms the cart

#### Scenario: Cart before claim
- **WHEN** the driver lists due orders and an approved lunch intent has no cart
- **THEN** it is listed as `needs_cart`, and reporting a cart does not move it to `placing`

#### Scenario: Two carts on one day
- **WHEN** two grocery intents for the work payer estimated $14 and $10, the first was placed at $22, and the driver reports a $9 cart for the second
- **THEN** $3 of the $25 budget is left, the $6 out-of-pocket amount passes the $4 overage cap, and the second intent goes to `awaiting_confirm` with the over-limit question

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
When an intent moves to `awaiting_confirm` for confirmation (a lunch cart, or a grocery cart while `auto_order` is off), Tare SHALL raise one `confirm_order` question showing the items, total, tip and delivery label; Yes SHALL make that cart claimable after checking it against the day's remaining payer budget, and No SHALL cancel the intent. When an intent moves to `awaiting_confirm` over the limit, Tare SHALL raise one `order_over_limit` question with the reason; Approve once SHALL make that exact cart claimable and Skip SHALL cancel the intent. A confirmed or approved cart that changes SHALL need a new answer. The Questions screen SHALL show the answer controls for both kinds.

#### Scenario: Confirm a lunch
- **WHEN** the driver reports a lunch cart of $20.40 with a $2 tip for a $25 budget
- **THEN** a confirm question is raised and the intent is claimable only after Yes

#### Scenario: A great deal over the cap
- **WHEN** the driver reports a $36 grocery cart against a $25 budget and a $4 overage cap, with the reason "bulk chicken at half price"
- **THEN** an over-limit question is raised and nothing is placed until Approve once
