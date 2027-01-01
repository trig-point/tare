## ADDED Requirements

### Requirement: Shared meal as a range

A shared or unlabeled restaurant meal SHALL be logged in one step as its dishes and the person's share. Each rough entry SHALL keep a calorie range, the day SHALL show a range, the same dish at the same place SHALL come back with its range, and Tare SHALL say how much one rough day matters.

#### Scenario: Shared dinner

- **WHEN** the person logs shared dishes with their share
- **THEN** the day shows a calorie range

#### Scenario: Same dish again

- **WHEN** a dish logged before at that place is logged again
- **THEN** its earlier range is offered

### Requirement: Dish parts

`log_meal_parts` SHALL accept dish parts with one restaurant for the meal. A dish part SHALL name the dish and a share `ate` of `of`, with an optional unit of pieces or g, where 0 < `ate` <= `of`, and MAY state an interval `ate_low` to `ate_high` that widens the entry's bounds. It MAY carry the whole dish's `kcal_low`, `kcal_high` and `source` (all three or none), with optional kcal (the midpoint when absent) and macros (missing ones stay unknown). A range needs a source and the person's confirmation. Entries SHALL be tagged as eating out, and the whole meal SHALL be written or none of it.

#### Scenario: Half of a dish

- **WHEN** a dish with no published match is sent with a range of 600 to 900 kcal, no kcal of its own and a share of 1 of 2
- **THEN** its entry keeps 300 to 450 kcal, with 375 as its number

#### Scenario: One part refused

- **WHEN** one part of the meal is refused
- **THEN** nothing from the meal is logged

### Requirement: Saved dishes

History SHALL be the person's saved foods matched on dish and restaurant, published numbers first, then newest. An estimated food SHALL be reused only when its serving is 1 "dish", a published one when it is 1 "dish" or "order"; source-linked and regular-meal foods SHALL be skipped. With no match, a sent range SHALL save a 1 "dish" food, and no range SHALL refuse the meal with `dish_range_needed`, naming the dish. A sent range SHALL update a saved estimate without bounds. An uncertain share of a published dish SHALL give the meal a range, since the share is what is uncertain. A new range SHALL replace an estimated match's numbers and source together. With no range sent, only a published food with a known kcal or an estimate with both bounds SHALL match. A published match SHALL NOT be changed, and the reply SHALL list the part in `range_not_used`. `search_foods` SHALL return each food's restaurant, `kcal_low` and `kcal_high`.

#### Scenario: No range known

- **WHEN** a dish with no usable saved food is sent without a range
- **THEN** the meal is refused with `dish_range_needed`, naming the dish

#### Scenario: Published numbers win

- **WHEN** a range that differs from the published numbers is sent for a published dish
- **THEN** the published numbers stay and the part is listed in `range_not_used`

### Requirement: Shared meal in the food chat

The food chat SHALL show a shared restaurant dish as its own row with an editable place, dish, whole-dish calorie range and share, and SHALL block Confirm while any of these is missing. One card SHALL name one place. Restaurant food the person ate alone, with no saved or published match, SHALL use the same row: the dish names the amount eaten, the share is 1 of 1, and the range is for that amount only. When the card has a restaurant, food from another one, named or not, SHALL stay a blank row rather than take the card's place. The model MAY name the place, dish and share and MAY guess the row's low and high, and SHALL NOT supply any other calorie or macro number. A guess with a missing, zero, reversed or out-of-limit side SHALL be left blank. The card SHALL mark a guess until the person edits it, any saved range or published dish SHALL replace it, and a confirmed guess SHALL be saved with a source that says it was a guess. A saved estimate SHALL fill a blank range, a typed range SHALL be kept whatever the model sends (except beside a published dish with unknown calories and a saved estimate, where the saved range is used), and a published dish with known calories SHALL show them as fixed. Dish rows SHALL be written together and only while online; when the outcome is unknown the retry SHALL send the identical request.

#### Scenario: Guessed range

- **WHEN** a shared dish with no saved or published numbers gets a usable guess
- **THEN** the card shows it as a guess and nothing is logged until the person confirms

#### Scenario: Restaurant food eaten alone

- **WHEN** the person names a few pieces or bites of restaurant food that has no saved or published numbers
- **THEN** the card shows a guess for the amount eaten, not for a full order, and nothing is logged until the person confirms

#### Scenario: Card without text

- **WHEN** the model sends a food card with no reply text
- **THEN** the chat shows a short reply that asks the person to check the card

#### Scenario: Guess edited

- **WHEN** the person edits a guessed range
- **THEN** it is theirs and no longer marked

#### Scenario: Saved range beats a guess

- **WHEN** the model guesses a dish that has a saved range at that place
- **THEN** the saved range is shown

#### Scenario: No range yet

- **WHEN** a shared dish has no saved, typed or guessed range
- **THEN** Confirm is blocked until the person types one

#### Scenario: Same dish again in chat

- **WHEN** the person names a dish logged before at that place
- **THEN** its saved range is shown and can be confirmed as it is

#### Scenario: Reply lost

- **WHEN** the reply to a dish write is lost and the person tries again
- **THEN** the same request is sent and the meal is logged once

### Requirement: Day range

`today` and `read_day` SHALL return `kcal_range` beside the totals, bounded as the adaptive fit bounds each entry, only when an estimated entry has stored bounds, and null when any entry's kcal is unknown. In a meal with a dish part, the meal's own `kcal_range` SHALL count published parts at their kcal; a meal without one SHALL answer as before. `today` SHALL return `rough_day_kcal`: the larger distance from the day's kcal to either bound, divided by the signed-day count in the window with this day counted, and null while the fit is learning or the day has no range.

#### Scenario: One rough entry

- **WHEN** a day holds an estimated entry with bounds and every entry's kcal is known
- **THEN** `today` and `read_day` return a `kcal_range`

#### Scenario: Unknown calories

- **WHEN** any entry's kcal is unknown
- **THEN** `kcal_range` is null

### Requirement: Day range on the screens

Today and the sign-off SHALL show the day's calorie range beside its single calorie number, and each food log row with both bounds SHALL show its own range. Calories left and every other number SHALL stay on the single number. Today SHALL say how much the day could move the average when `rough_day_kcal` rounds above 0.

#### Scenario: Day with a range

- **WHEN** the day has a calorie range
- **THEN** Today and the sign-off show it and calories left does not change

#### Scenario: Day without a range

- **WHEN** the day has no calorie range
- **THEN** no day range and no line about the average are shown
