## Why

Adding a meal to the meal-kit cart reports success while the cart the vendor's site shows never changes, so an agent believes a cart is filled when it is not. Weekly picks need cart writes that work.

## What Changes

- The private cart tools write to the cart the vendor's site shows, and read it back after each write.
- A private agent skill proposes the coming week's meals against Tare's targets and changes the cart only after a yes.

Both tasks land in the owner's private repositories. This repository holds only the plan.

## Capabilities

### New Capabilities

- `meal-kit-picks`: verified cart writes and weekly picks with approval.

## Impact

No change to Tare's code. The picks read Tare over MCP.
