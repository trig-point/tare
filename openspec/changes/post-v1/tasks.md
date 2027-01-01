## 1. Workout screen

- [x] 1.1 Workout screen layouts for an unfolded foldable phone and a wall tablet. CSS over the existing set rows and tabs; no package, no new behavior. (complexity: standard) (gate: none) Done: #420, merge 25f39b5 (MHA-537). Open: nothing for this row.
- [x] 1.2 Phone alert when a workout rest ends; a PR in the owner's separate private home automation repository, not this one. Built and switched on; the owner confirmed it during workouts. Done: Jan 1 (MHA-536). Open: nothing for this row. Builds on the rest end time Tare already publishes and the home automation platform's notifications. (complexity: standard) (gate: none)
- [x] 1.3 Body always shows the workout tile, cardio and rest days included, and a "Change workout" choice opens any session for today; two-user test. Builds on the schedule resolver, `today_workout` and the start tile; no package. (complexity: standard) (gate: none) Done: Dec 25 (#449, b4eb48f), live the same evening.

## 2. Food logging

- [x] 2.1 Log a shared restaurant meal by dishes and the person's share, kept as a calorie range; two-user test. Builds on the existing estimated amounts, meal part logging and intake ranges; no package. (complexity: judgment) (gate: none) Done: #423, merge 062354d (MHA-504). The engine half: dish parts in `log_meal_parts`, saved ranges by dish and restaurant, the day's `kcal_range` and `rough_day_kcal`. Open: the screens are 2.2 and 2.3.
- [x] 2.2 Shared restaurant meal in the food chat: an editable dish row that cannot be confirmed without a range. Split from 2.1 by its approach gate. Builds on 2.1's dish parts and ranges and the food chat card; no package. (depends on: 2.1, 2.4) (complexity: judgment) (gate: none) Done: #428, merge 8ece608 (MHA-544). The dish card with a typed range, an empty range refused. Open: the chat's own guess is 2.5.
- [x] 2.3 The day's calorie range on Today, the sign-off and the food log, with one line on how much a rough day moves the average. Web only. Builds on 2.1's `kcal_range` and `rough_day_kcal` and the existing screens; no package. (depends on: 2.1) (complexity: standard) (gate: none) Done: #425, merge 413c4f2 (MHA-546). Open: nothing for this row.
- [x] 2.4 The food chat server accepts a shared dish row and looks up its saved range. Split from 2.2 to keep each PR a normal size. Builds on 2.1's dish parts and ranges; no package. (depends on: 2.1) (complexity: judgment) (gate: none) Done: #427, merge 9f53b59 (MHA-552). Open: nothing for this row.
- [x] 2.5 The food chat may suggest a calorie range for a shared dish, shown as a guess that the person confirms. The owner allowed this on Dec 24. Builds on 2.2's dish card; no package. (depends on: 2.2) (complexity: judgment) (gate: none) Done: #433, merge e94219f (MHA-551). Open: a guess stays, still marked, when the place is corrected.
- [x] 2.6 Mark a day as a holiday: one estimate for the whole day, and the day's goals are not scored except medication; two-user test. Builds on the day sign-off operations, the intake insert and the daily goals read; no package. (complexity: standard) (gate: none) Done: Dec 25 (MHA-569, #446, d8d9132). Open: the app marks only today; an agent marks a past day.
- [ ] 2.7 OPS (no PR): the owner logs a full day of real food from the food chat. Done when that day needed no other tool and every food logged before went in without a question. The chat itself is built and live. (complexity: standard) (gate: none)
- [ ] 2.8 OPS (no PR): groceries reach the pantry from a chat agent inside the app. Done when the owner has added one real grocery order that way. The grocery chat's parts are built; the owner wants the agent to come from a separate agent tool. (complexity: standard) (gate: none)
- [ ] 2.9 The food chat guesses a calorie range for restaurant food eaten alone, for the amount eaten, and every food card comes with a short reply. The owner asked for the guess on Jan 1. Builds on 2.5's guess and 2.2's dish card; no package. (depends on: 2.5) (complexity: standard) (gate: none)

## 3. Groceries

- [ ] 3.1 Send the shopping list to a delivery service as a link over HTTP and MCP; two-user test. Builds on the delivery service's shopping list link API and the existing Grocy shopping list; no client library for one request. (complexity: standard) (gate: none)
- [x] 3.2 CANCELED, not built: no grocery source was found whose developer terms allow self-hosted use (MHA-155 canceled). Original task: External food-source plugin interface with one grocery adapter; two-user test. The first step is finding a grocery source whose developer terms allow self-hosted use. No package chosen: it depends on that source. (complexity: judgment) (gate: none)
- [x] 3.3 Agent skill that logs store groceries into the pantry from a receipt or a list, after one yes to the exact list; a PR in the owner's separate agent configuration repository, not this one. Builds on `propose_grocery`, `execute_grocery` and `save_pantry_binding`; no package. (complexity: standard) (gate: none) Done: Dec 28 (MHA-576, merged in that repository). Open: its first real receipt.

## 4. Health signals

- [x] 4.1 Store the day's water from a WaterH bottle's drink list, sent by Home Assistant over MQTT, with no drink counted twice; two-user test. Builds on the existing water signal and the scale's MQTT path; no new package. (complexity: standard) (gate: none) Done: Dec 25 (MHA-420, #443, 2075a85). It stays off until people are mapped to it.
- [ ] 4.2 OPS (no PR): connect the bottle to Home Assistant and switch the import on, away from home included. Done when a drink reaches Tare without being typed in and the day's total matches the bottle. Builds on 4.1 and the community ha-waterh integration, pinned to a reviewed commit. (depends on: 4.1) (complexity: standard) (gate: none)

## 5. Daily target

- [ ] 5.1 SPIKE (no PR): compare the inferred expenditure with a reference app. Done when a few weeks run side by side are compared and the decision to tune the smoothing or window, or keep them, is recorded. Builds on the existing daily target reader; no package. (complexity: standard) (gate: none)
- [ ] 5.2 Eating-out calorie ratio fitted from the weight trend, after a simulation proves it; two-user test. Builds on the existing expenditure fit and eating-out tag; no package chosen. (complexity: judgment) (gate: none)

## 6. Recipes

- [x] 6.1 A recipe keeps its source link and cooking steps, shown on the recipe question and the prep card; two-user test. Builds on the existing recipe records and `save_recipe`; no package. (complexity: standard) (gate: none) Done: #453, merge d6dcee6 (MHA-573). Open: nothing for this row.
- [x] 6.2 Find saved recipes by calories, protein, slot and excluded foods, in the app and over MCP; two-user test. Builds on `list_recipes` and the nutrition of a recipe's foods; no package. (depends on: 6.1) (complexity: standard) (gate: none) Done: #454, merge 6023726 (MHA-574). Open: nothing for this row.
- [x] 6.3 Agent skill that finds a published recipe fitting the person's targets and saves it as a draft with its link and steps; a PR in the owner's separate agent configuration repository, not this one. Builds on 6.1 and the agent's own web search; no recipe API, whose terms do not allow keeping a full recipe. (depends on: 6.1) (complexity: standard) (gate: none) Done: Dec 28 (MHA-575, merged in that repository). Open: its first real request.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "MHA-537", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "MHA-536", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "MHA-570", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.1", "ticket": "MHA-504", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": "MHA-544", "noPr": null, "dependsOn": ["2.1", "2.4"], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": "MHA-546", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": "MHA-552", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.5", "ticket": "MHA-551", "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "2.6", "ticket": "MHA-569", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.7", "ticket": "MHA-413", "noPr": "OPS", "dependsOn": ["2.2","2.5"], "complexity": "standard", "gate": "none", "waitsFor": "the owner trying the food chat with a day of real food" },
    { "task": "2.8", "ticket": "MHA-362", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "the owner's agent tool being able to run an agent inside another app" },
    { "task": "2.9", "ticket": "MHA-621", "noPr": null, "dependsOn": ["2.5"], "complexity": "standard", "gate": "none" },
    { "task": "3.1", "ticket": "MHA-310", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "the owner receiving a delivery-service developer key; applications are closed for now" },
    { "task": "3.2", "ticket": "MHA-155", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": "MHA-576", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "MHA-420", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.2", "ticket": "MHA-568", "noPr": "OPS", "dependsOn": ["4.1"], "complexity": "standard", "gate": "none", "waitsFor": "Home Assistant hearing the bottle well where it usually stands" },
    { "task": "5.1", "ticket": "MHA-126", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "the owner runs the reference app beside Tare for a few weeks" },
    { "task": "5.2", "ticket": "MHA-346", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none", "waitsFor": "a simulation that passes the gate in MHA-346 (precision bar, several true ratios, capped false known)" },
    { "task": "6.1", "ticket": "MHA-573", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "6.2", "ticket": "MHA-574", "noPr": null, "dependsOn": ["6.1"], "complexity": "standard", "gate": "none" },
    { "task": "6.3", "ticket": "MHA-575", "noPr": null, "dependsOn": ["6.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
