## ADDED Requirements

### Requirement: Wide workout layouts

On an unfolded foldable phone the workout screen SHALL show the picture and tabs on the left and the sets on the right, and the sets SHALL stay in place while the left side scrolls. On a wall tablet it SHALL also keep the exercise list, Finish and Discard visible.

#### Scenario: Unfolded phone

- **WHEN** the screen is about 750 px wide and the left side is scrolled
- **THEN** the sets stay in place

#### Scenario: Wall tablet

- **WHEN** the screen is 1280 px wide
- **THEN** the exercise list, Finish and Discard are visible

### Requirement: Rest-end alert

The person's phone SHALL be alerted at the rest end time Tare publishes. Tapping the alert SHALL open the workout, and the alert SHALL clear when the next set is saved or the workout is finished or discarded.

#### Scenario: Another app is open

- **WHEN** a rest ends while another app is open or the screen is locked
- **THEN** the phone alerts on time

#### Scenario: Next set saved

- **WHEN** the next set is saved
- **THEN** the alert clears
