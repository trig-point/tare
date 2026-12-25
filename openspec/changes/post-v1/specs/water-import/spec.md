## ADDED Requirements

### Requirement: Bottle water import

Tare SHALL store each day's water from the drink list Home Assistant sends for a WaterH bottle, kept apart from water from doses and typed water. No drink in the list SHALL be counted twice.

#### Scenario: Drink from the bottle

- **WHEN** a drink list with a new drink arrives
- **THEN** the water of the drink's own day includes it once, however often the list is sent

#### Scenario: Day the list covers only in part

- **WHEN** a day began before the list did
- **THEN** that day's stored bottle water stays as it is

#### Scenario: Several sources of water

- **WHEN** a day has bottle water and water from a dose
- **THEN** the Body tab shows their sum
