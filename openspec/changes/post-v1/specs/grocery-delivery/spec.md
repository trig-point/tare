## ADDED Requirements

### Requirement: Delivery link

An operation over HTTP and MCP SHALL turn the current shopping list, or one store's items, into a delivery service link. Tare SHALL NOT check out or pay.

#### Scenario: List has items

- **WHEN** the operation runs with a development key
- **THEN** it returns a working link

#### Scenario: Empty list

- **WHEN** the list is empty
- **THEN** it returns an error and no link

### Requirement: Food-source plugin terms first

A grocery food-source adapter SHALL be built only against a source whose developer terms allow self-hosted, per-person use, and those terms SHALL be quoted in the adapter's pull request body before adapter code merges. Its orders SHALL restock the pantry and feed the shopping-gap output. Its order contract SHALL cover the full transaction beyond search, quote and submit: substitutions, order minimums, taxes, tips, promotions, order state, cancellation and error recovery.

#### Scenario: Plugin order

- **WHEN** a grocery plugin order is made
- **THEN** it restocks the pantry and feeds the shopping-gap output

#### Scenario: No acceptable terms

- **WHEN** no grocery source offers acceptable terms
- **THEN** the interface is not built and the finding is recorded
