import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { defineOperation, operationPerson } from "../operations/registry.ts";
import { restLength } from "./movements.ts";
import { SESSION_KEY_LENGTH } from "./schedule.ts";

// Memory only: a rest is over in minutes, so a restart may forget it.
type Rest = { endsAt: string; workout: string | null };
const rests = new WeakMap<Database, Map<number, Rest>>();

export const currentRest = (database: Database, userId: number) =>
  rests.get(database)?.get(userId) ?? null;

// The workout screen's search key: a day, a colon and a session key.
const workoutKey = zod.string().max("YYYY-MM-DD:".length + SESSION_KEY_LENGTH);

export const restOperations = [
  defineOperation({
    name: "set_workout_rest",
    method: "POST",
    path: "/api/workout-rest",
    modes: ["access", "fallback"],
    callerClass: "browser",
    admin: false,
    bodyLimit: 1024,
    input: zod.strictObject({
      seconds: restLength.nullable(),
      workout: workoutKey.optional(),
    }),
    output: zod.undefined(),
    handler({ seconds, workout }, context) {
      const { database, clock } = context;
      const userId = operationPerson(context).id;
      const people = rests.get(database) ?? new Map<number, Rest>();
      rests.set(database, people);
      if (seconds === null) people.delete(userId);
      else
        people.set(userId, {
          endsAt: new Date(
            clock.now().getTime() + seconds * 1000,
          ).toISOString(),
          workout: workout ?? null,
        });
      return { status: 204 };
    },
  }),
];
