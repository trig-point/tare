## ADDED Requirements

### Requirement: Restaurant items are stored with source keys
Tare SHALL store restaurants and their menu items per owner, each keyed by a source name and the source's own stable id, with name, category, description, base price, distance from each saved place, first seen, last seen and gone time. Tare SHALL ship no client, scraper or data for any particular source.

#### Scenario: Re-importing an item updates it
- **WHEN** a batch contains an item whose source name and source id already exist for the owner
- **THEN** the existing item is updated and no duplicate is created

#### Scenario: Another user's items stay separate
- **WHEN** two users import items with the same source keys
- **THEN** each user sees only their own items

### Requirement: Owner-only import endpoint
Tare SHALL accept batches of restaurants, items, variant prices and optional nutrition through an authenticated endpoint that writes only to the caller's own catalog. A batch SHALL say whether each restaurant's menu is complete. Invalid batches SHALL be rejected whole with the first problem named.

#### Scenario: Complete menu marks missing items gone
- **WHEN** a batch marks a restaurant's menu complete and omits an item that was live
- **THEN** that item gets a gone time and its nutrition and food links remain

#### Scenario: Partial menu never marks items gone
- **WHEN** a batch marks a restaurant's menu partial
- **THEN** no item of that restaurant is marked gone

#### Scenario: Malformed batch
- **WHEN** a batch has an item without a name or a negative price
- **THEN** nothing in the batch is saved and the response names the problem

### Requirement: Nutrition carries provenance with a fixed order
Each nutrition record SHALL belong to an item and an optional variant and SHALL carry kcal, optional protein, carbs, fat and fiber, an optional kcal range, a source note, and a provenance of `measured`, `published` or `estimated`. `measured` outranks `published`, which outranks `estimated`. A write whose provenance ranks below the stored record for the same item and variant SHALL be refused and leave the record unchanged.

#### Scenario: Estimate cannot replace a published number
- **WHEN** an estimated record is written for an item and variant that has a published record
- **THEN** the write is refused and the published record is unchanged

#### Scenario: Measured replaces published
- **WHEN** a measured record is written for an item and variant that has a published record
- **THEN** the measured record replaces it

#### Scenario: Different variants are independent
- **WHEN** an estimated record is written for a variant that has no record, while another variant of the same item is measured
- **THEN** the estimated record is saved

### Requirement: Prices are kept per variant
Tare SHALL store a price for each variant the source provides, and every use of nutrition with price SHALL pair a variant's nutrition with that variant's price, falling back to the item's base price only when the variant has none and saying so.

#### Scenario: Size-specific price
- **WHEN** an item has a small variant at one price and a large variant at a higher price, each with nutrition
- **THEN** each variant's value is computed from its own price
