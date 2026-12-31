## ADDED Requirements

### Requirement: Rotation recipes from raw inputs
Each person SHALL keep rotation recipes, written by agents or the browser through owner-only operations. A recipe SHALL have a name, the slot it fills (lunch, dinner or snack, by slot name), a base container count from 1 to 12, a state (`draft`, `approved` or `dropped`), a revision, an optional change note, an optional Grocy recipe id for availability, and 1 to 40 inputs. Each input SHALL reference exactly one owned food or source food with known kcal and protein, and an amount in raw grams (the food needs a weight-based serving) or in servings of the food's household measure, plus an optional note of at most 80 characters. A recipe's nutrition SHALL be computed from its inputs' labels with the same ingredient arithmetic as `save_batch_food`, never from a cooked weight. Saving with a stale revision SHALL be rejected. Another person's recipes SHALL never be read or changed.

#### Scenario: Household measure
- **WHEN** an input references a made-up rice food labeled per 1/4 cup dry (45 g) with 4 servings
- **THEN** the input reads as "1 cup dry" and contributes 4 servings of the label's nutrition

#### Scenario: Grams on a food without a weight serving
- **WHEN** an input gives raw grams for a food whose serving is "1 can"
- **THEN** the save is rejected with a stable error code naming the input

#### Scenario: Two people
- **WHEN** one person reads rotation recipes
- **THEN** another person's recipes are not returned

### Requirement: Scaling a batch to N containers
`plan_batch` SHALL accept only an `approved` recipe, and SHALL take that recipe, a container count from 1 to 12 and a target slot, and scale the recipe so each container's kcal is as close as possible to the slot's kcal share of the plan limits without passing it. Every scaled input SHALL be rounded to its step (for a serving input, 0.25 x max(1, 1 / the label amount) servings, so a 1/4 cup label steps by 1/4 cup and a 2 tbsp label by 1/2 tbsp; 5 g for gram inputs), with no input below one step, and nutrition SHALL be recomputed from the rounded inputs. When no rounded scale keeps each container at or under the slot's kcal share, `plan_batch` SHALL be rejected with a stable error code and write nothing. In one transaction, the batch SHALL insert one per-container food through the owned-food insert used by the food creation path, with serving size 1, serving unit "container", nutrition equal to the batch total divided by the count, and a source line naming the recipe and the count, and SHALL store its rounded inputs with each input's serving amount on the batch. A later recipe revision SHALL NOT change a planned batch's stored inputs. The scaled inputs SHALL be returned as display text in household measures or raw grams. `plan_batch` SHALL be idempotent by mutation id. A pantry binding on a per-container food SHALL be rejected with a stable error code.

#### Scenario: Scale a lunch batch
- **WHEN** a made-up recipe totals 2,200 kcal and 220 g protein at base scale, and a batch of 4 containers targets a 600 kcal lunch share
- **THEN** the inputs scale up to about 1.09 times base (550 kcal per container at base), each rounded to its step, and each container's kcal is at most 600

#### Scenario: Draft recipe
- **WHEN** an agent calls `plan_batch` with a recipe that is still a draft
- **THEN** it is rejected with a stable error code and no batch or food is created

#### Scenario: Recipe revised after planning
- **WHEN** a recipe gets a new revision after a batch was planned from it
- **THEN** the batch keeps its stored inputs and its per-container food

#### Scenario: Binding a container food
- **WHEN** an agent saves a pantry binding on a per-container food
- **THEN** it is rejected and the food stays unbound

#### Scenario: Inputs in measures
- **WHEN** a scaled batch is read
- **THEN** inputs read like "1 1/4 cup dry rice" and "900 g raw chicken thighs", and no cooked weight is asked for

#### Scenario: Retry
- **WHEN** `plan_batch` is retried with the same mutation id
- **THEN** one batch and one per-container food exist

### Requirement: Recipe drafts as questions
Saving a new recipe as a draft, a new revision of a draft, or a new revision of an `approved` recipe (which returns it to `draft`; graduation never applies to a revision) SHALL raise one `recipe_draft` question showing the recipe, its inputs and its per-container nutrition at base scale, superseding any open draft question for that recipe. The answer SHALL be Approve, or Change with a non-empty note of at most 500 characters. Approve SHALL make the recipe `approved`. Change SHALL store the note on the recipe for the agent and keep it a draft.

#### Scenario: Approve a draft
- **WHEN** the person approves a made-up chicken and rice lunch draft
- **THEN** the recipe is `approved` and can be scaled into a batch

#### Scenario: Change with a note
- **WHEN** the person answers Change with "no cilantro"
- **THEN** the recipe stays a draft with that note, and the agent's next revision raises a new question

#### Scenario: Revising an approved recipe
- **WHEN** the agent saves new inputs for an approved recipe after graduation
- **THEN** the recipe is a draft again with a `recipe_draft` question, and `plan_batch` rejects it until the person approves

### Requirement: Graduation
Once the person's last N recipe draft questions (the graduation count setting, default 5) were each answered Approve on their first question for that recipe, a newly saved recipe SHALL join as `approved` and raise one `recipe_joined` notice instead of a draft question. The notice SHALL accept Keep or Drop; Drop SHALL mark the recipe `dropped` and remove it from future batches, leaving existing batches alone. Any Change answer on a draft SHALL reset the count. A superseded draft question SHALL neither count nor reset the count, and a recipe's first question is its first answered one. A dropped recipe SHALL be restorable through the recipe operations.

#### Scenario: Bench is built
- **WHEN** the last five drafts were approved unchanged and the agent saves a sixth recipe
- **THEN** it is `approved` at once and a "Keep or Drop" notice is raised

#### Scenario: A change resets the count
- **WHEN** four drafts were approved unchanged and the fifth gets Change
- **THEN** the next new recipe is a draft with an approval question

#### Scenario: Drop from the notice
- **WHEN** the person answers Drop on a joined recipe
- **THEN** the recipe is `dropped` and existing batches made from it are unchanged

### Requirement: Scaled cooking steps

Steps SHALL mark every ingredient amount with braces around a whole number, decimal, fraction or mixed fraction and an optional unit. Times, temperatures and pan sizes SHALL remain unmarked. Invalid markers SHALL be refused with the step number. Recipe reads SHALL preserve markers for edits. Recipe and question screens SHALL show steps at scale 1. Batch reads and prep cards SHALL show steps without braces at the stored batch scale when current inputs have the same foods in the same positions and each calorie-bearing input matches its stored amount after the planner rounds it at that scale, or its unrounded scaled amount differs from the stored amount by at most 5 g, 1/4 serving or 5 percent of the stored amount, whichever is larger. Zero-calorie inputs SHALL be compared by food only. Otherwise steps SHALL appear at scale 1 with "The recipe changed after this batch was planned". Differences within that limit are accepted as too small to matter in the kitchen. At scale 1, amounts SHALL appear exactly as written. At other scales, teaspoons and tablespoons under 1/2 SHALL round to eighths and larger amounts to quarters. Cups SHALL round to the nearest quarter or third. Grams and milliliters under 20 SHALL round to whole units and larger amounts to 5. Pounds and ounces SHALL round to tenths, other units to halves, and amounts without a unit to whole numbers. Every amount SHALL remain above zero. Unmarked older steps SHALL remain unchanged, and a scaled prep card SHALL say "Step amounts are for the original size" when no step has a marker. Updating only the method SHALL preserve an approved recipe state.


#### Scenario: Scaled batch steps
- **WHEN** a batch has scale 1.2 and its recipe still has matching inputs and a step says `Add {1 1/2 cups} rice`
- **THEN** the prep card and batch read show `Add 1 3/4 cups rice`

#### Scenario: Recipe inputs change after planning
- **WHEN** a recipe's input is doubled after a batch is planned
- **THEN** that batch shows the step amounts at scale 1 and says "The recipe changed after this batch was planned"
