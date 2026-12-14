# Meal planning

## The ordering driver

An order intent is a planned order (lunch or groceries) with a payer, a day and a window. A driver is a program with an agent token that does the checkout. Tare decides what is allowed; the driver builds the cart, checks out, and reports what happened. Tare never sends the driver an instruction to buy: it only answers the four operations below.

Every call is scoped to the token's owner. Another person's intent reads as `not_found`.

### Operations

| Operation | Use |
| --- | --- |
| `list_due_orders` | Today's intents the driver can act on: approved or claimable, window open now, and the payer still allowing that channel, weekday and window. Each is `needs_cart` or `claimable`, with its lines or lunch estimate, payer and delivery labels, the window and its end as an ISO instant (`window_end`), remaining budget, allowance, tip percent, the current cart and the reason the last attempt failed. |
| `report_order_cart` | The cart the driver built, while the window is open. It never starts checkout. The reply gives the next state and the reason for it. |
| `claim_order` | Starts checkout on a `claimable` intent, with the `intent_id` and a UUID `mutation_id`. The reply's `claim` holds the cart, labels, `window_end` and `expired`. |
| `report_order_result` | How a claimed checkout ended: `placed`, `failed` or `cart_changed`, keyed by the claim's `mutation_id` and the intent id. |

The driver never resolves an `uncertain` order. The person does that in the app (see Window close and resolve).

### States the driver sees

| State | Meaning | Driver does |
| --- | --- | --- |
| `approved` | Covered by the week's approval, no cart yet | Build a cart and report it |
| `awaiting_confirm` | Tare needs the person's answer (a lunch, a cart over the limit, a changed cart, auto-order off, or an order changed after approval) | Nothing; list again later |
| `claimable` | The cart is confirmed and within limits | Claim it |
| `placing` | Claimed; checkout is under way | Check out and report the result |
| `placed` | The order went through | Nothing |
| `failed` | Nothing was bought and it cannot be retried (the window is over, or the person said it was not placed) | Nothing |
| `uncertain` | The outcome is unknown or over the allowance | Nothing; the person decides |
| `cancelled` | The window closed with no checkout, or the person cancelled | Nothing |

An `unapproved` intent is never listed.

### Confirmation questions

When a cart report, a claim or a checkout result sends an intent to `awaiting_confirm` for a reason, Tare asks the person in the same call, so the driver never raises a question itself:

- `confirm_order`, for a lunch, a changed cart, auto-order turned off, or an order changed after approval. Yes makes the intent `claimable` while the cart is within limits; No cancels it.
- `order_over_limit`, for a cart or a claim over the limit. Approve once allows the shown out-of-pocket amount for that cart only; Skip cancels the intent.

If a Yes finds the cart over its allowance, or an Approve once finds the amount higher than the one shown, the person gets an `order_over_limit` question with the current amount and the intent stays `awaiting_confirm`. A different cart closes the open question, and replaces it when the new cart needs an answer; an identical report leaves it open. Only the person can answer; an agent token gets `person_only`. The driver does nothing while a question is open; list due orders again later.

### Retry rules

- A claim over the limit returns `over_limit: true`, `state: "awaiting_confirm"` and `claim: null`, and writes no claim. The intent waits for the person; list due orders again later.
- The first result for a claim wins. A later report returns `applied: false` with the stored result in `claim.result`. A report that arrives after the person resolved the intent also returns `applied: false`, and nothing is stored.
- A claim is void once `claim.window_end` passes (`claim.expired` is true). Do not check out after `claim.window_end`.
- Use a new `mutation_id` for each new attempt: after `cart_changed`, after a `failed` result inside the window (and after reporting a new cart), and after the person approves again. Repeating an id replays the first claim.
- `failed` and `cart_changed` mean nothing was bought. If the outcome is unknown, report nothing and let the window-close job move the intent to `uncertain`.
- Tare checks a `placed` total against the payer's remaining budget and the cart's allowance. The driver's own out-of-pocket figure is kept for audit only.

### Window close and resolve

The window-close job runs every minute. Once an intent's window ends, the job cancels it if it is `unapproved`, `approved`, `awaiting_confirm` or `claimable`. A `placing` intent ends with its claim's `window_end`; if no result has arrived by then, it becomes `uncertain` and the person is asked whether the order went through. The job leaves `uncertain`, `placed`, `failed` and `cancelled` intents alone.

A result can still arrive after that. The first result for the claim is stored, unless the person has already resolved it (then the reply is `applied: false` and nothing is stored). A `placed` result moves an `uncertain` intent to `placed`, or leaves it `uncertain` when the total is over the allowance. `failed` and `cart_changed` move it to `failed`. An `uncertain` intent with a `placed` result counts at that result's total. Each time a result leaves the intent `uncertain`, the open question is replaced with one that shows the result's total and overage.

`resolve_order` is for the person, in the app only; the driver never calls it. It takes the intent id, a UUID `mutation_id` and an `outcome`:

- `placed`, with `total_cents`: the total counts against the intent's own day.
- `not_placed`: the intent becomes `failed`.
- `abandoned`: the intent becomes `cancelled`.

Repeating the same `mutation_id` with the same intent, outcome and `total_cents` returns the stored resolution; any other combination is a 409 `mutation_conflict`. The driver's own result is never overwritten.

The question is a second way to resolve an `uncertain` intent. It is an open `order_uncertain` question with the same three outcomes: Placed (with a total, which may be 0), Not placed and Abandoned. Placed without a total is rejected with 400 `invalid_answer` and changes nothing. Only the person can answer; an agent token gets `person_only`. An answer resolves the intent exactly as `resolve_order` does, without a `mutation_id`, and closes the question, as does a `resolve_order` call.

### Example

All names and amounts are made up. A person on UTC has a lunch intent (id 41) for Monday, 10:00 to 11:30, on payer "Work" with 2500 cents left and a 400 cent allowance.

1. At 10:05 `list_due_orders` returns intent 41 as `needs_cart`.
2. The driver builds a 2100 cent cart and calls `report_order_cart` with `intent_id: 41`, two items, `subtotal_cents: 1900`, `tip_cents: 200` and `total_cents: 2100`. A lunch always needs the person's answer, so the reply is `state: "awaiting_confirm"`, `reason: "needs_confirmation"`.
3. The same call raised a `confirm_order` question: "Place this order for $21.00?". The person answers Yes in the app. At 10:20, `list_due_orders` returns intent 41 as `claimable`.
4. The driver calls `claim_order` with `intent_id: 41` and `mutation_id: "0b1f6d1e-5c2a-4d7e-9a3b-2f4e8c1d7a90"`. The reply has `state: "placing"` and `claim.window_end: "2026-01-05T11:30:00.000Z"`.
5. Checkout succeeds. The driver calls `report_order_result` with the same `mutation_id`, `intent_id: 41` and `result: { kind: "placed", total_cents: 2100, out_of_pocket_cents: 0, external_order_id: "example-1001" }`. The reply is `applied: true`, `state: "placed"`.

If the result in step 5 never arrives, the intent becomes `uncertain` at 11:30 and the person decides what happened.

## Restaurant items on a lunch

When a lunch cart names a restaurant item, the week check counts the lunch by that item's known calories and protein in place of the lunch slot's share. If either value is unknown, the check uses the share and reports `lunch_estimated`. Logged intake still wins.
