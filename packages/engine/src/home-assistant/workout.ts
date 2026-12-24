import type { Database } from "better-sqlite3";
import { localDay } from "../logging/day.ts";
import { selectInstallId } from "../queries/home-assistant/select-install-id.ts";
import { readSchedule, resolveScheduledDay } from "../workout/operations.ts";
import { currentRest } from "../workout/rest.ts";
import type { Provider } from "./discovery.ts";

export const workoutTopic = (install: string, userId: number) =>
  `tare/${install}/${userId}/workout`;

export const workoutRestTopic = (install: string, userId: number) =>
  `tare/${install}/${userId}/workout_rest`;

// Midnight republish comes from the publisher's per-person day-end timer.
export function workoutProvider(
  database: Database,
  clock: { now(): Date },
): Provider {
  const install = selectInstallId(database)?.id ?? "";
  if (!install) throw new Error("Install id missing");
  return (person) => {
    const topic = workoutTopic(install, person.id);
    const restTopic = workoutRestTopic(install, person.id);
    const rest = currentRest(database, person.id);
    const schedule = readSchedule(database, person.id);
    const today = schedule
      ? resolveScheduledDay(
          database,
          person.id,
          schedule,
          localDay(
            clock.now().toISOString(),
            person.timezone,
            person.day_start_hour,
          ),
        )
      : null;
    return {
      entities: [
        {
          component: "sensor",
          key: "workout_today",
          config: {
            name: "Workout today",
            icon: "mdi:dumbbell",
            state_topic: topic,
            value_template: "{{ value_json.state }}",
            json_attributes_topic: topic,
            json_attributes_template:
              "{{ {'today': value_json.today, 'week': value_json.week, 'training_week': value_json.today.get('training_week') if value_json.today else none} | tojson }}",
          },
        },
        {
          component: "sensor",
          key: "workout_rest",
          config: {
            name: "Workout rest",
            device_class: "timestamp",
            state_topic: restTopic,
            value_template: "{{ value_json.ends_at }}",
            json_attributes_topic: restTopic,
            json_attributes_template:
              "{{ {'workout': value_json.workout} | tojson }}",
          },
        },
      ],
      state: {
        [restTopic]: JSON.stringify({
          ends_at: rest?.endsAt ?? null,
          workout: rest?.workout ?? null,
        }),
        [topic]: JSON.stringify({
          state: today?.name ?? "No schedule",
          today,
          week: schedule?.week ?? null,
        }),
      },
    };
  };
}
