## ADDED Requirements

### Requirement: Shared meal as a range

A shared or unlabeled restaurant meal SHALL be logged in one step as its dishes and the person's share. Each rough entry SHALL keep a calorie range, the day SHALL show a range, the same dish at the same place SHALL come back with its range, and Tare SHALL say how much one rough day matters.

#### Scenario: Shared dinner

- **WHEN** the person logs shared dishes with their share
- **THEN** the day shows a calorie range

#### Scenario: Same dish again

- **WHEN** a dish logged before at that place is logged again
- **THEN** its earlier range is offered
