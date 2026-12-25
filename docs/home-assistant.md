# Connect Home Assistant

Tare publishes its numbers to Home Assistant through an MQTT broker using MQTT discovery. Home Assistant shows them as one Tare device for the account, with sensors, `target_changed` and activity events, and a pair of buttons for each meal on hand.

## Set up the broker and Tare

Compose runs only Tare, not an MQTT broker. Use the broker Home Assistant already talks to, for example the Mosquitto add-on, and create a separate broker user for Tare with that broker's own instructions. Connect Home Assistant's MQTT integration to the same broker.

Set these in the private `.env` file described in [Deploy Tare](deploy.md). `.env.example` and `compose.example.yaml` already list them, and the [environment reference](deploy.md#environment-reference) gives every rule.

```dotenv
TARE_MQTT_URL=mqtt://broker.example.test:1883
TARE_MQTT_USERNAME=tare
TARE_MQTT_PASSWORD=replace-with-the-broker-password
```

- `TARE_MQTT_URL` takes only the scheme, host and port. Credentials, a path, a query or a fragment in the URL prevent startup. Use `mqtts://` for TLS.
- Put the broker user in `TARE_MQTT_USERNAME` and `TARE_MQTT_PASSWORD`. Set both or neither.
- Leave `TARE_MQTT_URL` empty to turn the publisher off.
- Change `TARE_HA_DISCOVERY_PREFIX` or `TARE_HA_STATUS_TOPIC` only if you changed them in Home Assistant's MQTT settings.

Recreate the Tare container to load the new settings, with `down` and then `up --detach --wait` as in [Deploy Tare](deploy.md); `docker compose restart` keeps the old settings. A broker that is down does not stop Tare from starting; it connects when the broker comes back.

## What Tare publishes

The device is named `Tare <username>`. Every entity on it goes unavailable when Tare stops.

| Entity | Unit | What it shows |
| --- | --- | --- |
| Calorie target | kcal | Today's calorie target. |
| Protein target | g | Today's protein target. |
| Calories remaining | kcal | Target minus what you have eaten today. |
| Protein remaining | g | Protein target minus protein eaten today. |
| Calories eaten today | kcal | Sum of today's entries with a known calorie value. Attribute `complete` is false while any entry is missing one. |
| Protein eaten today | g | The same for protein, with its own `complete` attribute. |
| Weight trend | kg | The latest smoothed weight. |
| TDEE estimate | kcal | The latest adaptive estimate of daily energy use. |
| Target changed | event | Fires when a recompute changes the stored target. Attributes `old_kcal`, `old_protein_g`, `new_kcal` and `new_protein_g`. |
| Activity | event | Fires once for each food, dose, weight or workout you log. See [Activity events](#activity-events). |
| `<meal> ate it`, `<meal> ate 3/4` | button | One pair per meal on hand. Pressing one logs that portion. |
| Last meal press | | Result of the last button press: `logged`, `stale_revision`, `invalid_press` or another error code, with `meal_id`, `action` and `at` attributes. Shows `none` until the first press since Tare started. |
| Workout today | | Today's session name, or the cardio or rest label. Shows `No schedule` until a schedule is stored. Attributes `today` (the entry with its movements), `week` and `training_week` (for example "Week 4 of 5, deload next week"; null with no cycle). |
| Workout rest | | When the current rest in the workout screen ends, as a timestamp. A past time stays until the next change. Shows `unknown` when no rest is set and after Tare restarts. Attribute `workout` names the workout the rest belongs to while a rest is set, else null. |

A number can be unknown: no target until the profile is set up and there is a first weigh-in, no remaining value while any entry today lacks a value, no trend without weigh-ins, no TDEE estimate until there is enough signed-off history. Home Assistant shows these as `unknown`. Do not treat unknown as zero in templates or automations.

Meal buttons come and go. A meal gets its pair when it is delivered or due today, and loses it when its last serving is eaten. Each press carries the meal's revision. A press sent again with the same revision, such as a double press, logs nothing and reports `logged` again. Any other press with an old revision logs nothing and reports `stale_revision`. A meal whose nutrition is not known yet still has buttons, but a press logs nothing and reports `meal_nutrition_pending` or `meal_nutrition_missing` until you answer its nutrition question in Tare.

`target_changed` and activity events are not replayed after a restart. An event that happens while the broker is unreachable fires when Tare reconnects, as long as Tare keeps running. An event that happens while only Home Assistant is offline is not delivered later.

## Find the entity ids

Tare suggests ids built from the username, such as `sensor.tare_alex_calorie_target`. Home Assistant keeps its own entity registry and may choose a different id, for example after a rename or a clash. Copy the ids from Settings > Devices & services > MQTT > `Tare <username>`.

## Example dashboard

[`home-assistant-dashboard.yaml`](home-assistant-dashboard.yaml) is a dashboard built only from core cards. Every id in it uses the placeholder `example`, as in `sensor.tare_example_calorie_target`. Replace each one with the id from your device page.

To use it as a YAML dashboard, copy the file into your Home Assistant configuration folder and add it to `configuration.yaml`:

```yaml
lovelace:
  dashboards:
    tare-food:
      mode: yaml
      title: Tare
      icon: mdi:scale-bathroom
      filename: home-assistant-dashboard.yaml
```

Restart Home Assistant to load it. Alternatively, create a dashboard in the interface, open its raw configuration editor and paste the file in.

The meal buttons sit in an entity filter card that hides ids Home Assistant does not know. List the ids of the meals you expect; any meal without buttons stays hidden. To show new meals without editing the dashboard, the community `auto-entities` card can match `button.tare_example_meal_*` instead.

## Activity events

The Activity entity fires one of these event types, with these attributes. Notes and descriptions are never included.

| Event type | Attributes |
| --- | --- |
| `food_logged` | `name`, `kcal`, `protein_g`, `slot` (the meal slot name, or none) |
| `dose_logged` | `medication`, `status` (`taken` or `skipped`) |
| `weight_logged` | `kg` |
| `workout_logged` | `kind`, `duration_minutes` (none for a workout logged by date only) |

Each record fires once, when it is logged. Editing or deleting it fires nothing, and a record deleted before Home Assistant receives its event never fires. Undoing a dose fires nothing; logging that dose again fires a new `dose_logged`. Stopping a medication skips its open doses without firing. Workouts imported from Oura fire when they first arrive, so the first sync after connecting Oura fires one `workout_logged` for each workout in its 30-day backfill. A meal logged in several parts fires one `food_logged` per part.

The examples below use the placeholder `example`. Replace the ids with the ones on your device page and `notify.mobile_app_example` with your phone's notification action.

A protein reminder at 8 PM when more than 40 g is left. It uses the Protein remaining sensor, not an event:

```yaml
alias: Tare protein reminder
triggers:
  - trigger: time
    at: "20:00:00"
conditions:
  - condition: numeric_state
    entity_id: sensor.tare_example_protein_remaining
    above: 40
actions:
  - action: notify.mobile_app_example
    data:
      title: Protein
      message: "{{ states('sensor.tare_example_protein_remaining') | round(0) }} g left today"
```

A chime when a dose is taken. Replace the media player and sound with your own; a light can flash instead with `light.turn_on` and `flash: short`:

```yaml
alias: Tare dose chime
mode: queued
triggers:
  - trigger: state
    entity_id: event.tare_example_activity
    not_from: unavailable
conditions:
  - condition: template
    value_template: >
      {{ trigger.to_state.attributes.event_type == 'dose_logged'
         and trigger.to_state.attributes.status == 'taken' }}
actions:
  - action: media_player.play_media
    target:
      entity_id: media_player.example_speaker
    data:
      media_content_id: media-source://media_source/local/chime.mp3
      media_content_type: music
```

A logbook entry for each workout:

```yaml
alias: Tare workout log
mode: queued
triggers:
  - trigger: state
    entity_id: event.tare_example_activity
    not_from: unavailable
conditions:
  - condition: template
    value_template: "{{ trigger.to_state.attributes.event_type == 'workout_logged' }}"
actions:
  - action: logbook.log
    data:
      name: Workout
      message: >
        {{ trigger.to_state.attributes.kind }}
        {%- if trigger.to_state.attributes.duration_minutes %},
        {{ trigger.to_state.attributes.duration_minutes }} min{% endif %}
      entity_id: event.tare_example_activity
```

An event entity's state changes each time it fires, so a state trigger on it runs once per event. `mode: queued` keeps events that arrive together, such as the parts of one meal, from being dropped while a run is in progress. Keep `not_from: unavailable` in the trigger: when Tare or Home Assistant restarts, the entity comes back from `unavailable` with the last event's attributes, and without it the automation runs again for an old event.

## Medication reminders

Tare publishes a sensor for each active medication. Its suggested entity ID starts with `sensor.tare_example_medication_`, where `example` is the account slug. Check the first sensor's ID on the device page and use that prefix for the automation. The prefix matches medications added later.

The example below sends a mobile notification while a sensor is due or late: when it enters that state, changes dose key, or reports more late doses. After a restart, the sensor comes back from `unavailable` and sends a reminder again, so a dose that became due during the outage still gets one. The `tag` names the dose, state and late count, so the repeat replaces the earlier notification. On Android, `alert_once` keeps the repeat silent while the earlier notification is still showing; iOS, and Android after the notification was dismissed, alert again. Replace `notify.mobile_app_example` with your phone's notification action.

```yaml
alias: Tare medication reminder
triggers:
  - trigger: event
    event_type: state_changed
conditions:
  - condition: template
    value_template: >
      {% set event = trigger.event.data %}
      {% set before = event.old_state %}
      {% set after = event.new_state %}
      {{ event.entity_id.startswith('sensor.tare_example_medication_')
         and after is not none
         and after.state in ['due', 'late']
         and (before is none or
              before.state != after.state or
              before.attributes.get('next_dose_key') != after.attributes.get('next_dose_key') or
              after.attributes.get('late_count', 0) > before.attributes.get('late_count', 0)) }}
actions:
  - variables:
      dose_key: "{{ trigger.event.data.new_state.attributes.get('next_dose_key') }}"
      can_log: "{{ trigger.event.data.new_state.state in ['due', 'late'] and dose_key is not none }}"
  - action: notify.mobile_app_example
    data:
      title: "{{ trigger.event.data.new_state.name }}"
      message: "{{ 'Dose due' if trigger.event.data.new_state.state == 'due' else 'Late dose' }}"
      data:
        tag: "{{ 'tare_' ~ dose_key ~ '_' ~ trigger.event.data.new_state.state ~ '_' ~ trigger.event.data.new_state.attributes.get('late_count', 0) }}"
        alert_once: true
        actions: "{{ [{'action': 'TARE_DOSE_' ~ dose_key, 'title': 'Log dose'}] if can_log else [] }}"
```

Add a second automation to send the dose key captured by the notification button. In the command topic, replace `<install>` and `<user_id>` with the first two levels after `tare/` in the sensor's discovery `state_topic`.

```yaml
alias: Log a Tare medication dose
triggers:
  - trigger: event
    event_type: mobile_app_notification_action
conditions:
  - condition: template
    value_template: "{{ trigger.event.data.action.startswith('TARE_DOSE_') }}"
actions:
  - action: mqtt.publish
    data:
      topic: tare/<install>/<user_id>/medication_press
      payload: "{{ {'dose_key': trigger.event.data.action[10:]} | tojson }}"
      qos: 1
      retain: false
```

A medication due every few days can stay late for a week or more, and the automation above reminds you only when something changes. Add this one to repeat the reminder daily. Its `Log dose` button uses the automation above that publishes the press. The date in the `tag` and the missing `alert_once` make each day's reminder alert again.

```yaml
alias: Tare late interval medication reminder
triggers:
  - trigger: time
    at: "18:00:00"
actions:
  - repeat:
      for_each: >
        {{ states.sensor
           | selectattr('entity_id', 'match', 'sensor.tare_example_medication_')
           | selectattr('state', 'eq', 'late')
           | selectattr('attributes.every_days', 'defined')
           | selectattr('attributes.every_days')
           | map(attribute='entity_id')
           | list }}
      sequence:
        - variables:
            dose_key: "{{ state_attr(repeat.item, 'next_dose_key') }}"
        - action: notify.mobile_app_example
          data:
            title: "{{ state_attr(repeat.item, 'friendly_name') }}"
            message: Late dose
            data:
              tag: "{{ 'tare_' ~ dose_key ~ '_' ~ now().date() }}"
              actions: "{{ [{'action': 'TARE_DOSE_' ~ dose_key, 'title': 'Log dose'}] }}"
```

Tare ignores the button once the dose is no longer due or late. Changing which dose the sensor shows never changes the key on a notification already sent.

## Workout rest alerts

This example shows a silent countdown while a rest runs and alerts once when it ends. A new or cleared rest first removes both notifications, and the sensor going unavailable is ignored. Tapping either one opens the running workout: replace `https://tare.example.com` with your Tare address. The countdown (`chronometer` and `when`) needs the Android app.

```yaml
alias: Tare rest alert
mode: restart
triggers:
  - trigger: state
    entity_id: sensor.tare_example_workout_rest
conditions:
  # Unavailable, or a past end repeated or coming back from it, must not restart the run.
  - condition: template
    value_template: >
      {% set before = trigger.from_state.state if trigger.from_state else 'none' %}
      {% set after = trigger.to_state.state %}
      {{ after != 'unavailable' and (after == 'unknown'
         or as_timestamp(after, 0) > as_timestamp(now()) or before not in ['unavailable', after]) }}
actions:
  - action: notify.mobile_app_example
    data:
      message: clear_notification
      data:
        tag: tare_rest_countdown
  - action: notify.mobile_app_example
    data:
      message: clear_notification
      data:
        tag: tare_rest_over
  - variables:
      ends: "{{ as_timestamp(states('sensor.tare_example_workout_rest'), 0) | int }}"
      link: >
        https://tare.example.com/?workout={{ state_attr('sensor.tare_example_workout_rest', 'workout') | default('', true) | urlencode }}
  - condition: template
    value_template: "{{ ends > as_timestamp(now()) }}"
  - action: notify.mobile_app_example
    data:
      title: Rest
      message: Resting
      data:
        tag: tare_rest_countdown
        channel: Tare rest countdown
        importance: low
        priority: high
        ttl: 0
        chronometer: true
        when: "{{ ends }}"
        clickAction: "{{ link }}"
        url: "{{ link }}"
  # The sensor drops fractions of a second, so wait one more to never alert early.
  - delay:
      seconds: "{{ max(0, ends - as_timestamp(now())) + 1 }}"
  - action: notify.mobile_app_example
    data:
      title: Rest over
      message: Start the next set
      data:
        tag: tare_rest_over
        priority: high
        ttl: 0
        clickAction: "{{ link }}"
        url: "{{ link }}"
  - action: notify.mobile_app_example
    data:
      message: clear_notification
      data:
        tag: tare_rest_countdown
```

## Water from a WaterH bottle

Home Assistant can send the drinks a WaterH bottle recorded to Tare, using the [ha-waterh](https://github.com/raymanvh/ha-waterh) integration and its Recent drinks sensor. Tare adds them up per day and keeps the total as that day's water from WaterH. Water from doses and water you log yourself are kept separately, and the Body tab shows the sum.

Set the people and, if you want, the base topic, then recreate the container:

```dotenv
TARE_WATER_USERS={"alex":"alex"}
TARE_WATER_TOPIC=water/drinks
```

Each key is one topic level, so this example reads `water/drinks/alex`. It needs `TARE_MQTT_URL`. A message looks like this:

```json
{"from":"2030-03-01T00:00:00+00:00","drinks":[{"id":"a1","time":"2030-03-02T09:15:00+00:00","ml":250}]}
```

- `from` is where the list starts, and the list must hold every drink since then. Tare writes a day only when it starts at or after `from`, today included. With a day start of 4 AM and a list that begins at midnight today, nothing is written before 4 AM.
- After a change of time zone or day start, the days still in the list are added up again with the new setting.
- A drink that leaves the list is taken out of its day's total.
- Tare ignores a message with bad JSON, a name it does not know, a time in the future, an amount below 0 or above 10,000 ml, or a day over 10,000 ml, and logs one line without its contents.
- Publish retained, so Tare catches up after a restart.

This example sends the list whenever the sensor changes. Replace the sensor id, the topic and the name with yours. It sends nothing while the sensor is unavailable or its drink list is missing or empty. `from` is midnight on the day of the oldest listed drink, because a list starts over after the integration is removed and added again, and an earlier `from` would set the days before it to 0.

```yaml
alias: Send bottle drinks to Tare
mode: queued
triggers:
  - trigger: state
    entity_id: sensor.example_recent_drinks
  - trigger: homeassistant
    event: start
conditions:
  - condition: template
    value_template: >
      {{ has_value('sensor.example_recent_drinks')
         and state_attr('sensor.example_recent_drinks', 'drinks') is not none
         and state_attr('sensor.example_recent_drinks', 'drinks') | count > 0 }}
actions:
  - action: mqtt.publish
    data:
      topic: water/drinks/alex
      retain: true
      qos: 1
      payload: >
        {% set ns = namespace(drinks=[]) %}
        {% for drink in state_attr('sensor.example_recent_drinks', 'drinks') %}
          {% set ns.drinks = ns.drinks + [{'id': drink.id | string, 'time': drink.time, 'ml': drink.ml}] %}
        {% endfor %}
        {% set oldest = ns.drinks | map(attribute='time') | map('as_datetime') | min | as_local %}
        {{ {'from': oldest.replace(hour=0, minute=0, second=0, microsecond=0).isoformat(),
            'drinks': ns.drinks} | tojson }}
```

A medication taken with water from the bottle should have its own water amount removed (edit the medication and clear it), or that water counts twice.

## Replay and copies

Discovery and state messages are retained on the broker. Tare publishes all of them again whenever it connects to the broker and whenever Home Assistant announces it is online on the status topic, so a restart of either side restores every entity.

Tare stores an install id in its database and uses it in topics, device ids and as its MQTT client id. A copy of the database, such as a restored backup started next to the original, has the same install id. Never connect two Tare instances started from one database to the same broker: they publish over each other and the broker disconnects one when the other connects.

## Trust

Anyone who can use your Home Assistant can press your Tare buttons. A press logs food on your Tare account without signing in to Tare. Give Home Assistant access only to people you would trust to log your meals, and check Last meal press if an entry looks wrong.

Medication names and dose status are retained MQTT messages. Anyone with read access to the broker topics or the Home Assistant device can see them. Anyone who can publish to the medication command topic can mark a due or late dose taken.

Products found through food lookups (USDA and Open Food Facts) are cached once for the whole install. The cache does not record who looked a product up, though each product keeps the time it was retrieved. Your own foods, meals and intake stay with your account.
