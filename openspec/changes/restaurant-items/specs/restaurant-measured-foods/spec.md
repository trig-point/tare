## ADDED Requirements

### Requirement: Record weighed nutrition
The owner SHALL be able to record measured nutrition for a restaurant item and variant, which follows the provenance order.

#### Scenario: Weighing replaces the estimate
- **WHEN** the owner records measured nutrition for an item whose record is estimated
- **THEN** the record becomes measured with the new values

### Requirement: Promote an item to a saved food
The owner SHALL be able to turn a restaurant item with nutrition into a saved eating-out food, linked to the item, so it can be logged in one step. Promoting again SHALL update the same food rather than create another.

#### Scenario: Promote a measured item
- **WHEN** the owner promotes a measured item
- **THEN** a saved eating-out food with those values exists and is linked to the item

#### Scenario: Promote twice
- **WHEN** the owner promotes the same item after updating its measured values
- **THEN** the linked food is updated and no second food is created
