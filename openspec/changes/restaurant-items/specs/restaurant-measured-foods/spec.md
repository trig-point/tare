## ADDED Requirements

### Requirement: Record weighed nutrition
The owner SHALL be able to record measured nutrition for a restaurant item and variant, creating the variant if it does not exist. It follows the provenance order.

#### Scenario: Weighing replaces the estimate
- **WHEN** the owner records measured nutrition for an item whose record is estimated
- **THEN** the record becomes measured with the new values

### Requirement: Promote an item to a saved food
The owner SHALL be able to turn a restaurant item variant with measured or published nutrition into a saved eating-out food, linked to that item and variant, so it can be logged in one step. Estimated nutrition SHALL NOT be promoted. The food carries the existing label provenance. Each variant links to at most one food. Promoting the same variant again SHALL update its linked food; another variant of the same item gets its own food.

#### Scenario: Promote a measured item
- **WHEN** the owner promotes a measured item
- **THEN** a saved eating-out food with those values exists and is linked to the item

#### Scenario: Two sizes make two foods
- **WHEN** the owner promotes the small and the large variant of one item
- **THEN** two linked foods exist, and promoting the large again updates only its food

#### Scenario: Estimates are not promoted
- **WHEN** the owner tries to promote a variant whose nutrition is estimated
- **THEN** the request is refused and no food is created

#### Scenario: Promote twice
- **WHEN** the owner promotes the same item after updating its measured values
- **THEN** the linked food is updated and no second food is created
