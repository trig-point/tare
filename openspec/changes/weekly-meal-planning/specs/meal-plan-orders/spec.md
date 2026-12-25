## ADDED Requirements

### Requirement: Payers and spending limits
Plan settings SHALL hold named payers, each with an amount per day in cents (or none for an uncapped personal card), the weekdays it can spend on, one or more local spending windows, a delivery label (`work` or `home`), and the channels it can buy (`groceries`, `lunch` or both). Unspent amounts SHALL NOT carry over to another day. Settings SHALL also hold the out-of-pocket overage cap in cents (example 400), one to six tip ranges by delivery distance (each a limit in miles and a tip in cents, the limits strictly rising and only the last range open ended; with none saved, $4 up to 2 miles, $5 up to 4 and $6 farther), the bad-weather extra in cents (0, the default, for off), and `auto_order`, which SHALL default to off and SHALL be changeable only from the person's browser session, never from an agent or service token. A week day whose budget use is `lunch` or `toss_up` SHALL store the payer, window and estimated lunch total its lunch uses; the payer SHALL allow that weekday and the `lunch` channel. Changing a `lunch` or `toss_up` day's payer, window or estimated lunch total SHALL follow the order intent lifecycle's day change rows and SHALL NOT re-open week approval. Tare SHALL store no street address, card number or vendor credential; of a card it keeps only an opaque id, a brand and the last four digits. Invalid windows, unknown weekdays and negative amounts SHALL be rejected with a stable error code.

#### Scenario: A work budget
- **WHEN** a made-up person saves a work payer of $25 per day, Monday to Friday, windows 10:00 to 11:30 and 14:00 to 16:00, delivered to `work`, for groceries and lunch
- **THEN** the payer is saved and `auto_order` remains off

#### Scenario: Weekend spending
- **WHEN** a grocery intent on a Saturday names the work payer
- **THEN** it is rejected because the payer cannot spend on Saturday

#### Scenario: Toss-up day without a lunch payer
- **WHEN** a day is set to `toss_up` with a payer that cannot buy lunch
- **THEN** the write is rejected and the day is unchanged

#### Scenario: Lunch window changed after approval
- **WHEN** Thursday's lunch intent is `awaiting_confirm` and the agent changes Thursday's lunch window in the approved week
- **THEN** the open `confirm_order` question is superseded, the intent is `approved` with the new window and no cart, its next cart needs confirmation, and no "Approve this week?" question is raised

#### Scenario: Payer change while the lunch is claimable
- **WHEN** Thursday's lunch intent is `claimable` and the agent changes Thursday's payer
- **THEN** the change is rejected and the intent stays `claimable`

### Requirement: Move a day between home and work delivery
Tare SHALL offer one browser-only operation that takes a day of an approved week, the week revision, a target delivery (`home` or `work`) and, when several payers fit, a payer name. It SHALL be scoped to the signed-in person, run in one transaction and advance the revision once. It SHALL change each live order of the day in place, lunch and groceries, keeping grocery lines, order day and window. It SHALL refuse the whole day while any order of the day is `placing` or `uncertain`. A `placed` order SHALL stay as it is, and the reply SHALL list what moved and what stayed; when nothing can move it SHALL refuse. Each order SHALL take a payer with the target delivery that allows its purpose, weekday and window: one candidate is used, with several the person names one, and with none the refusal (`ask_agent_to_add_payer`) says to add a way to pay in Settings. A payer's daily amount SHALL apply as usual. When any order cannot move, nothing SHALL move. The day's stored lunch payer SHALL follow the move unless the day's lunch is already placed. When only the stored lunch window has ended, the day's other open orders SHALL still move and the stored lunch SHALL stay as it is. With no live order, a `lunch` or `toss_up` day before its window ends and with no placed lunch SHALL change only the stored lunch payer, supersede its open toss-up question and report that nothing is ordered; any other day with no live order SHALL be refused. Nothing is ordered until the person confirms. A home cart currently needs the home address selected in DoorDash, and grocery orders are not placed automatically.

#### Scenario: A day at home
- **WHEN** the person moves a day whose lunch is `awaiting_confirm` and whose groceries are `claimable` to `home`
- **THEN** both intents keep their ids, take a home payer, are `approved` with no cart, the open `confirm_order` question is superseded and no "Approve this week?" question is raised

#### Scenario: Old work cart after the move
- **WHEN** the driver then claims the old cart, or reports a cart labelled for work or with no payer and delivery
- **THEN** each is refused

#### Scenario: Lunch already placed
- **WHEN** the day's lunch is `placed` and its groceries are `approved`
- **THEN** the groceries move, the lunch and the stored lunch payer stay

#### Scenario: Back to a spent work budget
- **WHEN** an order does not fit the work payer's daily amount on the way back
- **THEN** no order of the day moves

### Requirement: Order intents and shelf-life timing
An agent SHALL write a week's order intents through owner-only operations with the week's revision. Each intent SHALL have a day, a purpose (`groceries` or `lunch`), a payer allowed that weekday and channel, one window inside the payer's windows (for a lunch intent, the day's stored window), the payer's delivery label, an estimated total in cents, a cap (for a capped payer, its daily amount plus the overage cap; none for an uncapped payer) that is recorded for display while the out-of-pocket rule below limits spending, and for groceries 1 to 60 lines. A grocery intent SHALL belong to the week that contains its order day, and each of its lines SHALL feed the first prep day after that order day. Each line SHALL have a name, a quantity text, an estimated price in cents and a freshness class: `staple`, `frozen`, or `fresh` with an expected keep in days and an optional freeze-on-arrival flag. For a capped payer, a day's intents that are not `cancelled` or `failed` SHALL NOT exceed the payer's daily amount in estimated totals. The order checks SHALL fail a `fresh` line whose order day plus its keep falls before the prep day it feeds, unless it is marked freeze on arrival, with reason `order_too_early`, and SHALL fail a day whose budget use is `lunch` (not `toss_up`) that is not free and has no lunch intent that is not `cancelled`, with reason `lunch_order_missing`; on today, a lunch intent cancelled after its window opened SHALL satisfy the check. The order checks SHALL run only in `check_week` and `submit_week` and SHALL judge what the check scope rule in the week-approval capability covers. Delivered groceries SHALL continue to enter the pantry through `record_grocery_order`.

#### Scenario: Chicken ordered too early
- **WHEN** raw chicken with a 2-day keep is ordered on Tuesday for the next Sunday prep
- **THEN** `check_week` reports `order_too_early` for that line unless it is marked freeze on arrival

#### Scenario: Staples any day
- **WHEN** dry rice is ordered on Monday for the next Sunday prep
- **THEN** the line passes the timing check

#### Scenario: Over the day's budget
- **WHEN** two intents on the same weekday for the work payer estimate $14 and $13 against a $25 budget
- **THEN** the second write is rejected

#### Scenario: Replacement after a cancel
- **WHEN** the person tapped No on a $20 lunch cart for the work payer and the agent adds a $18 replacement lunch intent that day
- **THEN** the replacement is accepted because the cancelled intent no longer counts toward the $25 budget

#### Scenario: Lunch day with no order
- **WHEN** Thursday's budget use is `lunch` and the week has no lunch intent for Thursday
- **THEN** `check_week` fails Thursday with `lunch_order_missing`

#### Scenario: Fresh line on a free day
- **WHEN** a fresh line is ordered on a free Tuesday too early for the next prep
- **THEN** `check_week` reports `order_too_early` for it

#### Scenario: Free lunch day
- **WHEN** Thursday's budget use is `lunch`, Thursday is marked free, and there is no lunch intent
- **THEN** `check_week` reports no `lunch_order_missing` for Thursday

### Requirement: Remaining budget and out-of-pocket amount
For a payer and day, the remaining budget SHALL be the payer's daily amount minus the stored cart totals of that payer's same-day intents in `placing`, or in `uncertain` with no placed result, and the placed totals of those in `placed` or in `uncertain` with a placed result, and never less than zero. A cart's out-of-pocket amount SHALL be its total minus the remaining budget, or zero when the total is within it. A cart's allowance SHALL be the overage cap, or, when an `order_over_limit` question approved that exact cart, the larger of the cap and the out-of-pocket amount it approved. A cart SHALL be within limits when its out-of-pocket amount does not exceed its allowance, and over the limit when it exceeds it. An uncapped payer SHALL have no daily amount, so its carts SHALL always be within limits. The intent being evaluated SHALL NOT count against its own remaining budget.

#### Scenario: Small overage needs no ask
- **WHEN** the work payer's first intent today was placed at $22 and the driver reports a $6 cart for a second intent
- **THEN** $3 is left, the $3 out-of-pocket amount does not exceed the $4 cap, and the cart is within limits

#### Scenario: Two carts on one day
- **WHEN** the work payer's first intent today was placed at $22 and the driver reports a $9 cart for a second intent
- **THEN** the $6 out-of-pocket amount exceeds the $4 cap and the cart is over the limit

#### Scenario: Budget already overspent
- **WHEN** an approved great deal left the work payer $11 over today's $25 budget and the driver reports a $2 cart for another intent
- **THEN** the remaining budget is $0 and the cart's out-of-pocket amount is $2, within the $4 cap

#### Scenario: Uncertain checkout holds its budget
- **WHEN** the first intent's $22 checkout is `uncertain` and the driver reports a $9 cart for a second intent
- **THEN** the remaining budget is $3 and the cart is over the limit

### Requirement: Order intent lifecycle
Each order intent SHALL be in exactly one state: `unapproved`, `approved` (it needs a cart), `awaiting_confirm`, `claimable`, `placing`, `placed`, `failed`, `uncertain` or `cancelled`; `placed`, `failed` and `cancelled` SHALL be terminal. An intent SHALL move only as the transition table below allows, and any other event in a state SHALL be rejected with a stable error code. Every new cart SHALL need confirmation, lunch or groceries, with `auto_order` on too. That an intent was added or changed after its week was approved SHALL be stored on the intent and SHALL survive every row, including a `failed` report returning it to `approved`. Answering a question SHALL close it. Opening a question, or leaving `awaiting_confirm` or `uncertain` by any event other than answering, SHALL supersede any other open `confirm_order`, `order_over_limit` or `order_uncertain` question for that intent. Reporting a cart identical to the intent's stored cart, apart from its over-limit reason, delivery distance, bad-weather extra, unmatched reasons and unmatched line order, SHALL change nothing and raise nothing. No row SHALL re-open week approval or raise an `approve_week` question. Each window below is the intent's own window, and a day change applies to the day's live lunch intent, the one that is not `placed`, `failed` or `cancelled`.

| State | Event | Actor | Guard | Next state | Question raised |
| --- | --- | --- | --- | --- | --- |
| (none) | add intent | agent | payer, window and day budget rules hold; the week is not approved | `unapproved` | none |
| (none) | add intent | agent | payer, window and day budget rules hold; the week is approved | `approved` (its cart needs confirmation) | none |
| (none) | toss-up Yes | person | approved week; the day's payer budget rule on estimates holds with the day's estimated lunch total | `approved`, with the day's payer, window and estimated lunch total; the day's budget use becomes `lunch` | none |
| `unapproved` | week approval covering it | person | the approval record's revision check passes | `approved` | none |
| `unapproved` | change intent | agent | the payer, window and day budget rules hold; the week is not approved | `unapproved` | none |
| `approved`, `awaiting_confirm` | change intent | agent | the payer, window and day budget rules hold; the week is approved | `approved` (cart and allowance cleared; its cart needs confirmation) | none |
| (none) | day change: the day's payer, window or estimated lunch total changed and the day has no live lunch intent | agent | the payer allows the weekday and the `lunch` channel; the window is inside the payer's windows | no intent; the day is updated and an open `order_lunch_today` question for it is superseded | none |
| `unapproved` | day change | agent | the payer, window and day budget rules hold; the week is not approved | `unapproved` with the new values | none |
| `approved`, `awaiting_confirm` | day change | agent | the payer, window and day budget rules hold; the week is approved | the day's lunch intent `approved` with the new values (cart and allowance cleared; its cart needs confirmation) | none |
| `claimable`, `placing`, `uncertain` | day change | agent | always rejected | unchanged | none |
| `approved`, `awaiting_confirm`, `claimable` | move day delivery | person, browser only | approved week; no intent of the day is `placing` or `uncertain`; a payer with the target delivery passes the weekday, channel, window, ended-window and daily amount rules | `approved` with the new payer (same intent; cart and allowance cleared; its cart needs confirmation) | none |
| `unapproved`, `approved`, `awaiting_confirm`, `claimable` | cancel | agent, or the sweep bumping its lunch day | none | `cancelled` | none |
| `approved`, `awaiting_confirm`, `claimable` | report cart | driver | the window is open; the cart is over the limit | `awaiting_confirm` | `order_over_limit` |
| `approved`, `awaiting_confirm`, `claimable` | report cart | driver | the window is open; within limits | `awaiting_confirm` | `confirm_order` |
| `awaiting_confirm` | Yes on `confirm_order` | person | the cart is still within limits | `claimable` | none |
| `awaiting_confirm` | Yes on `confirm_order` | person | the cart is now over the limit | `awaiting_confirm` | `order_over_limit` |
| `awaiting_confirm` | Approve once on `order_over_limit` | person | the cart's current out-of-pocket amount does not exceed the amount the question showed; records the shown amount as the cart's allowance | `claimable` | none |
| `awaiting_confirm` | Approve once on `order_over_limit` | person | the cart's current out-of-pocket amount exceeds the amount the question showed | `awaiting_confirm` | `order_over_limit` with the current amount |
| `awaiting_confirm` | No on `confirm_order`, or Skip on `order_over_limit` | person | none | `cancelled` | none |
| `claimable` | claim | driver | the window is open; the cart is within limits | `placing` | none |
| `claimable` | claim | driver | the window is open; the cart is now over the limit | `awaiting_confirm` | `order_over_limit` |
| `placing` | report `placed` | driver | the placed total's out-of-pocket amount does not exceed the cart's allowance | `placed` | none |
| `placing` | report `placed` | driver | the placed total's out-of-pocket amount exceeds the cart's allowance | `uncertain` | `order_uncertain`, showing the overage |
| `placing` | report `failed` | driver | the window is open | `approved` (cart cleared, reason kept) | none |
| `placing` | report `failed` | driver | the window has closed | `failed` | none |
| `placing` | report `cart_changed` with the checkout cart | driver | the window is open | as for report cart, with the checkout cart | as for report cart |
| `placing` | report `cart_changed` | driver | the window has closed | `failed` | none |
| `placing` | window closes with no result | job | none | `uncertain` | `order_uncertain` |
| `uncertain` | report `placed` | driver | the placed total's out-of-pocket amount does not exceed the cart's allowance | `placed` | none |
| `uncertain` | report `placed` | driver | the placed total's out-of-pocket amount exceeds the cart's allowance | `uncertain` | `order_uncertain`, showing the overage |
| `uncertain` | report `failed` or `cart_changed` | driver | none | `failed` | none |
| `unapproved`, `approved`, `awaiting_confirm`, `claimable` | window closes | job | none | `cancelled` | none |
| `uncertain` | resolve as placed, with the total, through the owner operation or `order_uncertain` | person | none | `placed` | none |
| `uncertain` | resolve as not placed | person | none | `failed` | none |
| `uncertain` | resolve as abandoned | person | none | `cancelled` | none |

#### Scenario: Grocery cart with auto ordering on
- **WHEN** `auto_order` is on, an approved grocery intent's window is open, and the driver reports a cart within limits
- **THEN** the intent is `awaiting_confirm` with a `confirm_order` question

#### Scenario: Confirmed lunch is placed
- **WHEN** the driver reports a lunch cart of $20.40 with a $2 tip against a $25 budget, the person taps Yes, and the driver claims it and reports `placed`
- **THEN** a `confirm_order` question was raised, and the intent ends `placed`

#### Scenario: Great deal approved once
- **WHEN** the driver reports a $36 grocery cart against a $25 budget and a $4 overage cap with the reason "bulk chicken at half price", the person taps Approve once, nothing else is spent that day, and the driver claims it
- **THEN** the intent moves to `placing` on that claim with no new question

#### Scenario: Approved great deal after other spending
- **WHEN** the person approved the $36 cart once with an $11 out-of-pocket amount, and another $10 intent for the same payer is placed before the claim
- **THEN** the out-of-pocket amount is now $21, the claim moves the intent to `awaiting_confirm`, and a new `order_over_limit` question is raised

#### Scenario: Spending while the great-deal question is open
- **WHEN** the over-limit question showed an $11 out-of-pocket amount, another $10 intent for the same payer is placed, and the person then taps Approve once
- **THEN** the intent stays `awaiting_confirm` and a new `order_over_limit` question shows $21

#### Scenario: Late result after the window
- **WHEN** a claimed intent went `uncertain` at its window's close and the driver then reports `placed` with a $19 total
- **THEN** the intent is `placed` with $19 counted against that day's budget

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
Each weekday SHALL record how its budget is used: `groceries`, `lunch`, `toss_up` or `none`. On a toss-up day, a job SHALL raise one `order_lunch_today` question, "Order lunch today? It fits the plan.", when the day's stored lunch window opens and only if the day's payer budget rule holds with the day's estimated lunch total; a job retry SHALL return the open question, and a Yes the toss-up Yes row rejects SHALL close the question and keep the planned lunch. Yes SHALL create a lunch order intent for that day with the day's stored payer and window, as the toss-up Yes row of the order intent lifecycle, and unlink the planned lunch container so the sweep moves it. No SHALL keep the planned lunch. The question SHALL be superseded when the day's stored lunch window closes. No question SHALL be raised on a free day or a day whose week is not approved, and an open question SHALL be superseded by any change to its day. The Questions screen SHALL show Yes and No controls for it.

#### Scenario: Toss-up morning
- **WHEN** Wednesday is a toss-up day whose stored lunch window opens at 10:00
- **THEN** one "Order lunch today? It fits the plan." question is raised at 10:00

#### Scenario: Yes to lunch
- **WHEN** the person taps Yes on the Questions screen
- **THEN** a lunch intent exists for Wednesday whose cart needs confirmation, no "Approve this week?" question is raised, and the prepped lunch container is unplaced for the sweep

#### Scenario: Free day
- **WHEN** a toss-up day is marked free
- **THEN** no lunch question is raised that day

#### Scenario: Window closes
- **WHEN** the question is still open after the day's stored lunch window closes
- **THEN** it is superseded and the planned lunch stays

### Requirement: Driver contract
Tare SHALL expose owner-scoped operations for a private driver, callable by agent tokens: report payment cards, list due orders, report a cart, claim an order, and report an order's result. Each due order SHALL carry the tip ranges and the bad-weather extra; a claim SHALL carry no tip rule, so a later settings edit leaves a claimed tip as it was. The due list SHALL hold intents in `approved` or `claimable` whose own window is open now and whose payer allows today, marked `needs_cart` or `claimable`. A cart report MAY name the `payer` and `delivery` of the due order it was built for; Tare SHALL refuse a mismatch with `cart_payer_mismatch`, and SHALL refuse a report that lacks either one for a `home` delivery intent with `cart_payer_required`. A lunch order question SHALL name the earlier dish when the cart before it ordered another restaurant item or variant. Reporting a cart SHALL store the exact cart (items, subtotal, tip, total, the delivery distance in miles when known, for lunch the restaurant item it orders, and the driver's reason when the cart is over the limit) and move the intent as the order intent lifecycle's report cart rows say. A claim SHALL carry a mutation id, follow the lifecycle's claim rows, and on success return the cart, payer label, delivery label and `card_id`; each due order SHALL carry `card_id` too, null for the account's default card. A claim of a payer whose chosen card is not in the last reported list SHALL be refused with `payer_card_missing`, writing nothing; a retry with the same mutation id SHALL return the same claim, and any other claim of a `placing` intent SHALL be rejected. A claim SHALL be void for checkout once the intent's window closes, and a retry after that SHALL return the claim marked expired. The driver SHALL report `placed` with the total, out-of-pocket amount and an external order id, `failed` with a reason, or `cart_changed` with the checkout cart. A job SHALL apply the lifecycle's window-close rows when each intent's window closes, superseding any open question for a cancelled intent. The person SHALL resolve `uncertain` intents through an owner operation. A cart report MAY carry `weather_extra_cents`, the part of the tip added for bad weather; Tare SHALL store it with the cart, SHALL refuse one below 0 or above the tip, and SHALL NOT compare it with the setting or the amount it sent. The driver SHALL take the amount from the due order it built the cart from, add it to the tip once before any limit check, report it, and omit it when none applied; after a claim it SHALL NOT read the weather again, and on `cart_changed` it SHALL carry the claimed extra if the tip still includes it. A grocery cart report MAY carry `unmatched_lines`, the planned lines the store could not supply, each with a name, quantity and reason (`no_match`, `several_matches`, `size_unclear`, `pack_too_large`, `sold_by_weight` or `refused_by_store`). Tare SHALL store them with the cart, SHALL return them in the due and claim views, SHALL read a cart without them as an empty list, and SHALL refuse a lunch cart that has any. Tare SHALL NOT place orders itself.

#### Scenario: Card list reported
- **WHEN** the driver reports a card list
- **THEN** it replaces that person's stored list and the report time, and no operation returns the card list to an agent

#### Scenario: Chosen card gone
- **WHEN** a payer's chosen card is not in the last reported list
- **THEN** its claim is refused with payer_card_missing, the intent stays claimable, and the person is asked once, never offered another card by answering

#### Scenario: No cards
- **WHEN** the driver reports an empty list
- **THEN** the person has a reported list with no cards, which differs from never reported

#### Scenario: Bad card list
- **WHEN** a list holds a repeated id, an id that is a card number, a brand with a digit or over 20 characters, last four that are not four digits, or over 30 cards
- **THEN** it is refused with invalid_request and the stored list is unchanged

#### Scenario: Cart before claim
- **WHEN** the driver lists due orders and an approved lunch intent has no cart
- **THEN** it is listed as `needs_cart`, and reporting a cart does not move it to `placing`

#### Scenario: Claim twice
- **WHEN** a second driver run claims an intent already `placing` with a new mutation id
- **THEN** the claim is rejected and the intent stays with the first claim

#### Scenario: Week not yet approved
- **WHEN** a week is still `submitted` and one of its intents' windows is open
- **THEN** that intent is `unapproved` and not listed as due

#### Scenario: Order added after approval
- **WHEN** an intent was added after the week's approval, `auto_order` is on, and the driver reports a grocery cart within limits
- **THEN** the intent is `awaiting_confirm` with a `confirm_order` question and is claimable only after Yes

### Requirement: Confirm each lunch and ask over the limit
The `confirm_order` question SHALL show the cart's items, total, tip with its delivery distance (or that the distance is unknown), on its own line how much of the tip is for bad weather when the cart's extra is above 0, and delivery label and accept Yes or No. Both this question and `order_over_limit` SHALL name the unmatched lines, the first five and a count of the rest, and the Questions screen SHALL list them all with a short reason. The `order_over_limit` question SHALL show the cart, its out-of-pocket amount and the driver's reason and accept Approve once or Skip. The `order_uncertain` question SHALL show the claimed cart and accept Placed (with the total), Not placed or Abandoned, applying the matching `uncertain` row. Each SHALL be raised and answered only as the order intent lifecycle says, and a cart reported again with a change SHALL need a new answer, except that a repeat report differing only in its delivery distance, bad-weather extra, over-limit reason, unmatched reasons or unmatched line order counts as the same cart and keeps the person's answer. The Questions screen SHALL show the answer controls for all three kinds.

#### Scenario: Changed cart
- **WHEN** the person approved a cart once and the driver then reports a different cart for that intent
- **THEN** the approval does not carry over and the new cart is judged with the overage cap as its allowance
