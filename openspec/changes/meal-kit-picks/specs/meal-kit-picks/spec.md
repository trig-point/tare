## ADDED Requirements

### Requirement: Cart writes are verified

A cart add or remove SHALL act on the cart the vendor's site shows for that delivery and SHALL read that cart back before reporting success. Confirming an order SHALL order what that cart holds. The cart tools SHALL accept either of a delivery's two dates.

#### Scenario: Added meal is missing

- **WHEN** a meal is added and the read-back cart does not contain it
- **THEN** the tool reports failure

#### Scenario: Add then remove

- **WHEN** a meal is added through the tool and then removed through it
- **THEN** the site's cart shows it and then no longer shows it

### Requirement: Picks need a yes

Weekly picks SHALL be ranked against Tare's targets, the person's history and ratings and their dietary rules, and SHALL be shown for approval before any cart change. After a yes, the picks SHALL change the cart only through the page's own buttons.

#### Scenario: No approval

- **WHEN** picks are proposed and not approved
- **THEN** the cart is unchanged

#### Scenario: Approval

- **WHEN** the person approves the picks for a real week
- **THEN** the cart matches them

#### Scenario: How the cart changes

- **WHEN** approved picks are put in the cart
- **THEN** only the page's own buttons change it
