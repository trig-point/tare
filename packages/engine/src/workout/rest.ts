import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { defineOperation, operationPerson } from "../operations/registry.ts";
import { restLength } from "./movements.ts";

// Memory only: a rest is over in minutes, so a restart may forget it.
const ends = new WeakMap<Database, Map<number, string>>();

export const restEndsAt = (database: Database, userId: number) =>
  ends.get(database)?.get(userId) ?? null;

export const restOperations = [
  defineOperation({
    name: "set_workout_rest",
    method: "POST",
    path: "/api/workout-rest",
    modes: ["access", "fallback"],
    callerClass: "browser",
    admin: false,
    bodyLimit: 1024,
    input: zod.strictObject({ seconds: restLength.nullable() }),
    output: zod.undefined(),
    handler({ seconds }, context) {
      const { database, clock } = context;
      const userId = operationPerson(context).id;
      const people = ends.get(database) ?? new Map<number, string>();
      ends.set(database, people);
      if (seconds === null) people.delete(userId);
      else
        people.set(
          userId,
          new Date(clock.now().getTime() + seconds * 1000).toISOString(),
        );
      return { status: 204 };
    },
  }),
];
