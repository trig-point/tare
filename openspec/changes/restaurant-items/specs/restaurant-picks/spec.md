## ADDED Requirements

### Requirement: Value score
Tare SHALL score each live item variant with nutrition and a price as protein per 100 kcal multiplied by protein per dollar. Items without protein, kcal or price, or with zero kcal or a zero price, SHALL have no score and SHALL sort after scored items. Zero protein with positive kcal and price scores zero.

#### Scenario: Lean and cheap beats either alone
- **WHEN** item A has 60 g protein, 500 kcal, $12 and item B has 60 g protein, 1,500 kcal, $9
- **THEN** item A scores higher than item B

#### Scenario: Price breaks a tie on leanness
- **WHEN** item A and item B both have 50 g protein and 500 kcal, A costs $10 and B costs $15
- **THEN** item A scores higher than item B

### Requirement: Lunch-picks MCP tool
Tare SHALL provide an MCP tool that returns live items ranked by value score, filtered by place label, maximum distance in miles, minimum protein, maximum kcal and text, each result showing its provenance. Estimated results SHALL be labeled as worth testing rather than known values. The tool SHALL return at most 20 results by default and accept a limit up to 100.

#### Scenario: Filtered picks
- **WHEN** an agent asks for picks within 2 miles of the place "home" with at least 40 g protein
- **THEN** only live items whose restaurant is within 2 miles of "home" and that have at least 40 g protein are returned, best score first, each with provenance

#### Scenario: Empty catalog
- **WHEN** the owner has no restaurant items
- **THEN** the tool says the catalog is empty, distinct from a search with no matches

### Requirement: Picks say what a topping change saves
Each pick SHALL carry up to two default toppings of 50 kcal or more, largest first, with the calories saved by leaving each off and by halving it. Toppings SHALL NOT change the score, order or filters.

#### Scenario: A heavy default topping
- **WHEN** a picked variant has a default topping of 250 kcal
- **THEN** the pick says leaving it off saves 250 kcal and half saves 125
