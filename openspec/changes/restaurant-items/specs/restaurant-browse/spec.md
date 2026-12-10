## ADDED Requirements

### Requirement: Browse page
The web app SHALL have a page listing the owner's live restaurant items in a table with restaurant, item, variant, price, kcal, protein, carbs, fat, protein per 100 kcal, protein per dollar, value score, provenance, distance and last seen. Every column SHALL sort. The page SHALL filter by text, saved place, maximum distance, minimum protein, maximum kcal and provenance, and SHALL toggle items without nutrition. It SHALL be usable at phone width.

#### Scenario: Sorting by protein per dollar
- **WHEN** the owner sorts by protein per dollar
- **THEN** rows order by that value and items without it come last

#### Scenario: Estimates are visible as estimates
- **WHEN** a row's nutrition is estimated
- **THEN** the row shows the estimated label and its kcal range when one exists

#### Scenario: Empty catalog
- **WHEN** the owner has no restaurant items
- **THEN** the page says no restaurant items have been imported and links to the restaurants guide
