## ADDED Requirements

### Requirement: Restaurant items are stored with source keys
Tare SHALL store restaurants and their menu items per owner, each keyed by a source name and the source's own stable id. A restaurant has a name and, for each place label the source supplies (for example "home"), a distance in miles. Places are free-text labels from the source; Tare keeps no saved-places table. An item has a name, category, description, first seen, last seen and gone time. Every batch that contains an item, complete or partial, sets its last seen to the batch time and clears its gone time; first seen is set once. Restaurants carry no timestamps; a closed restaurant arrives as a complete menu with no items, and a restaurant with no live items shows nothing. Tare SHALL ship no client, scraper or data for any particular source.

#### Scenario: Re-importing an item updates it
- **WHEN** a batch contains an item whose source name and source id already exist for the owner
- **THEN** the existing item is updated and no duplicate is created

#### Scenario: Another user's items stay separate
- **WHEN** two users import items with the same source keys
- **THEN** each user sees only their own items

### Requirement: Owner-only import endpoint
Tare SHALL accept batches of restaurants, items, variant prices and optional nutrition through an authenticated endpoint that writes only to the caller's own catalog. A batch SHALL say whether each restaurant's menu is complete. A complete menu SHALL fit in one batch. Nutrition in a batch SHALL name its provenance and a non-empty source note. Invalid batches SHALL be rejected whole with the path and reason of the first problem. The response SHALL count restaurants, items, items marked gone, nutrition records saved and nutrition records skipped.

#### Scenario: Complete menu marks missing items gone
- **WHEN** a batch marks a restaurant's menu complete and omits an item that was live
- **THEN** that item gets a gone time and its nutrition and food links remain

#### Scenario: A returning item is live again
- **WHEN** an item marked gone appears in a later batch, complete or partial
- **THEN** its gone time is cleared, its last seen is updated, and its first seen, nutrition and food links are kept

#### Scenario: A complete menu drops a size
- **WHEN** a complete menu keeps an item but omits one of its named variants
- **THEN** that variant is marked gone, so it neither shows nor ranks and never falls back to the base price; its nutrition is kept, and it is live again if a later batch includes it

#### Scenario: Partial menu never marks items gone
- **WHEN** a batch marks a restaurant's menu partial
- **THEN** no item of that restaurant is marked gone

#### Scenario: Malformed batch
- **WHEN** a batch has an item without a name or a negative price
- **THEN** nothing in the batch is saved and the response names the problem

### Requirement: Nutrition carries provenance with a fixed order
Each nutrition record SHALL belong to an item variant (the empty variant meaning the item itself) and SHALL carry kcal, optional protein, carbs, fat and fiber, an optional kcal range, a source note, and a provenance of `measured`, `published` or `estimated`. `measured` outranks `published`, which outranks `estimated`. A write with the same or a higher provenance SHALL replace the stored record. A write whose provenance ranks below the stored record for the same item and variant SHALL be refused and leave the record unchanged. Within an import batch, a refused record SHALL be skipped and counted, and the rest of the batch SHALL still apply.

#### Scenario: Estimate cannot replace a published number
- **WHEN** an estimated record is written for an item and variant that has a published record
- **THEN** the write is refused and the published record is unchanged

#### Scenario: Measured replaces published
- **WHEN** a measured record is written for an item and variant that has a published record
- **THEN** the measured record replaces it

#### Scenario: Skipped downgrade inside a batch
- **WHEN** a batch carries an estimated record for a variant that has a measured record, plus a new item
- **THEN** the measured record is unchanged, the new item is saved, and the response counts one skipped record

#### Scenario: Different variants are independent
- **WHEN** an estimated record is written for a variant that has no record, while another variant of the same item is measured
- **THEN** the estimated record is saved

### Requirement: Prices are kept per variant
Prices are whole cents in the install's own currency; Tare does not convert currencies. Tare SHALL store price and nutrition together on each item variant, so a price-only or nutrition-only update keeps the other. Tare SHALL store a price for each variant the source provides, and every use of nutrition with price SHALL pair a variant's nutrition with that variant's price, falling back to the base price (the price on the item's empty variant) only when the variant has none, and marking the result as using the base price.

#### Scenario: Base price fallback
- **WHEN** a named variant has nutrition but no price and the item's empty variant has a price
- **THEN** value uses the empty variant's price and the result is marked as using the base price

#### Scenario: Size-specific price
- **WHEN** an item has a small variant at one price and a large variant at a higher price, each with nutrition
- **THEN** each variant's value is computed from its own price

### Requirement: Variants keep published topping lists
The import SHALL accept an optional topping list per variant with published numbers only. A missing list SHALL keep the stored one, an empty list SHALL clear it, and a list SHALL replace it. A list SHALL NOT create a variant, and an invalid list SHALL reject the whole batch.

#### Scenario: A later batch without the list
- **WHEN** a variant with a stored list is imported again without one
- **THEN** the list is kept

#### Scenario: A variant that is not stored
- **WHEN** a list is sent for a variant with no price or nutrition
- **THEN** its toppings are counted as skipped and nothing is stored for it
