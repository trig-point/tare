import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import { localDay } from "../logging/day.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { selectLoggedSessions } from "../queries/select-logged-sessions.ts";
import { selectWorkoutSchedule } from "../queries/workout/select-workout-schedule.ts";
import { upsertWorkoutSchedule } from "../queries/workout/upsert-workout-schedule.ts";
import { activityCategory } from "../signals/activity-kinds.ts";
import { findLastSets, type LastSets, lastSets } from "./last-sets.ts";
import { findMovement, type MovementCard, movementCard } from "./movements.ts";
import {
  chooseSession,
  type LoggedSession,
  movement,
  resolveToday,
  rotationEntryFor,
  type ScheduleDocument,
  scheduleDocument,
  sessionAlternates,
  sessionKey,
  todayEntry,
  upNext,
} from "./schedule.ts";

const documentLimit = 60_000;
const todayWorkout = todayEntry.extend({
  rotation_entry: zod.string().nullable(),
  alternates: zod.array(
    zod.strictObject({
      key: zod.string(),
      name: zod.string(),
      where: zod.string(),
    }),
  ),
  sessions: zod.array(
    zod.strictObject({
      key: zod.string(),
      name: zod.string(),
      where: zod.string(),
      movement_count: zod.number(),
    }),
  ),
  up_next: zod.string().nullable(),
  last_logged: zod
    .strictObject({ session: zod.string(), day: zod.string() })
    .nullable(),
  movements: zod.array(
    movement.extend({
      card: movementCard.nullable(),
      last: lastSets.nullable(),
    }),
  ),
});

const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent",
  admin: false,
} as const;

export function readSchedule(
  database: Database,
  userId: number,
): ScheduleDocument | null {
  const row = selectWorkoutSchedule(database, { user_id: userId });
  if (!row) return null;
  return scheduleDocument.parse({
    ...JSON.parse(row.document),
    updated: row.updated_at,
  });
}

function loggedOn(database: Database, userId: number, day: string) {
  return selectLoggedSessions(database, { user_id: userId, day }).flatMap(
    (row) =>
      row.session_key ? [{ ...row, session_key: row.session_key }] : [],
  );
}

function resolveOn(
  database: Database,
  userId: number,
  schedule: ScheduleDocument,
  day: string,
) {
  const logged = loggedOn(database, userId, day);
  const stored = selectWorkoutSchedule(database, { user_id: userId });
  const nextSessionAt = stored?.next_session_at ?? null;
  const today = resolveToday(schedule, day, logged, nextSessionAt);
  return { logged, today, nextSessionAt };
}

/** Resolves a day with what was logged, so every reader of the schedule agrees. */
export function resolveScheduledDay(
  database: Database,
  userId: number,
  schedule: ScheduleDocument,
  day: string,
) {
  return resolveOn(database, userId, schedule, day).today;
}

// A session already logged that day keeps the entry it was logged with.
function entryOnDay(
  schedule: ScheduleDocument,
  logged: LoggedSession[],
  day: string,
  session: string | null,
) {
  if (session === null) return null;
  const done = logged.find(
    (row) => row.day === day && row.session_key === session,
  );
  return done ? done.rotation_entry : rotationEntryFor(schedule, session);
}

const claims = (schedule: ScheduleDocument, owner: string, key: string) =>
  owner === key || schedule.sessions[owner]?.alternates?.includes(key);

/** Checks the session a workout reports, and fills in the rotation entry it stands for. */
export function checkLoggedSession(
  database: Database,
  userId: number,
  kind: string,
  day: string,
  claim: { session_key?: string; rotation_entry?: string },
) {
  const { session_key: key } = claim;
  if (key === undefined) return { session_key: null, rotation_entry: null };
  if (activityCategory(kind).category !== "strength")
    throw new OperationError(400, "session_not_workout");
  const schedule = readSchedule(database, userId);
  if (!schedule || !Object.hasOwn(schedule.sessions, key))
    throw new OperationError(400, "session_not_scheduled");
  if (claim.rotation_entry !== undefined) {
    if (
      !schedule.rotation.includes(claim.rotation_entry) ||
      !claims(schedule, claim.rotation_entry, key)
    )
      throw new OperationError(400, "session_not_scheduled");
    return { session_key: key, rotation_entry: claim.rotation_entry };
  }
  // The day's own entry decides first, so a shared alternate follows the day it was done on.
  const { logged, today } = resolveOn(database, userId, schedule, day);
  const { session } = today;
  const onDay = session !== null && claims(schedule, session, key);
  return {
    session_key: key,
    rotation_entry: onDay
      ? entryOnDay(schedule, logged, day, session)
      : rotationEntryFor(schedule, key),
  };
}

/** Writes the whole schedule inside the caller's write transaction. */
export function saveSchedule(
  context: Pick<OperationContext, "database" | "clock">,
  userId: number,
  document: Omit<ScheduleDocument, "updated">,
  updated: string | undefined,
) {
  // Leaves room for the updated stamp and the MCP envelope, so a stored copy can always be sent back.
  if (Buffer.byteLength(JSON.stringify(document)) > documentLimit)
    throw new OperationError(413, "schedule_too_large");
  const stored = selectWorkoutSchedule(context.database, { user_id: userId });
  if ((stored?.updated_at ?? undefined) !== updated)
    throw new OperationError(409, "schedule_conflict");
  // Strictly later than the stored stamp, so a stale copy never matches a newer write.
  const stamp = new Date(
    Math.max(
      context.clock.now().getTime(),
      stored ? Date.parse(stored.updated_at) + 1 : 0,
    ),
  ).toISOString();
  // Only a changed next_session is an override; edits that carry it along are not.
  const changed =
    (stored ? (JSON.parse(stored.document).next_session ?? null) : null) !==
    document.next_session;
  const row = upsertWorkoutSchedule(context.database, {
    user_id: userId,
    document: JSON.stringify(document),
    updated_at: stamp,
    next_session_at: changed ? stamp : (stored?.next_session_at ?? null),
  });
  if (!row) throw new Error("Schedule save returned no row");
  return { ...document, updated: row.updated_at };
}

export const workoutOperations = [
  defineOperation({
    ...shared,
    name: "read_workout_schedule",
    description:
      "Read the workout schedule. schedule is null when none is stored; send its updated back with a replace.",
    method: "GET",
    path: "/api/workout-schedule",
    input: zod.strictObject({}),
    output: zod.strictObject({ schedule: scheduleDocument.nullable() }),
    handler(_input, context) {
      return {
        status: 200,
        body: {
          schedule: readSchedule(context.database, operationPerson(context).id),
        },
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "replace_workout_schedule",
    description:
      "Replace the whole workout schedule, up to 60 KB. Include the updated you last read; omit it only for the first write.",
    method: "POST",
    path: "/api/workout-schedule",
    bodyLimit: 65_536,
    input: scheduleDocument,
    inputIssues: true,
    output: zod.strictObject({ schedule: scheduleDocument }),
    handler(input, context) {
      const person = operationPerson(context);
      const { updated, ...document } = input;
      const schedule = writeTransaction(context.database, () =>
        saveSchedule(context, person.id, document, updated),
      );
      return { status: 200, body: { schedule } };
    },
  }),
  defineOperation({
    ...shared,
    name: "today_workout",
    description:
      "Today's workout: the dated entry, else the weekday template, with movements. Each movement's card is its library card, null when none matches its name. last is the working sets of the newest earlier session that logged that name, null when none. alternates lists the sessions that can stand in for it. sessions lists every session; pass any key as session to get its movements, without changing the schedule. Once a session is logged today, it is returned for the rest of the day. up_next is the session the rotation gives next, last_logged the newest logged one and its day. today is null when no schedule is stored.",
    method: "GET",
    path: "/api/workout-schedule/today/:session?",
    input: zod.strictObject({ session: sessionKey.optional() }),
    output: zod.strictObject({ today: todayWorkout.nullable() }),
    handler(input, context) {
      const person = operationPerson(context);
      return {
        status: 200,
        body: {
          today: workoutToday(
            context.database,
            person,
            context.clock.now(),
            input.session,
          ),
        },
      };
    },
  }),
];

export function workoutToday(
  database: Database,
  person: { id: number; timezone: string; day_start_hour: number },
  now: Date,
  session?: string,
) {
  const schedule = readSchedule(database, person.id);
  if (!schedule && session !== undefined)
    throw new OperationError(400, "session_not_scheduled");
  if (!schedule) return null;
  const day = localDay(
    now.toISOString(),
    person.timezone,
    person.day_start_hour,
  );
  const {
    logged,
    today: planned,
    nextSessionAt,
  } = resolveOn(database, person.id, schedule, day);
  const known = logged.filter((row) =>
    Object.hasOwn(schedule.sessions, row.session_key),
  );
  // Only this view reopens any logged session; goals and Home Assistant use resolveScheduledDay.
  const done = known.find((row) => row.day === day);
  const scheduled =
    (done && chooseSession(schedule, planned, done.session_key)) || planned;
  const last = known[0];
  const today =
    session === undefined
      ? scheduled
      : chooseSession(schedule, scheduled, session);
  if (!today) throw new OperationError(400, "session_not_scheduled");
  const cards = new Map<string, MovementCard | null>();
  const history = new Map<string, LastSets | null>();
  const entry = entryOnDay(schedule, logged, day, scheduled.session);
  return {
    ...today,
    // Only an entry the selected session can claim, or the guide's first save is refused.
    rotation_entry:
      entry !== null && today.session && claims(schedule, entry, today.session)
        ? entry
        : null,
    alternates: sessionAlternates(schedule, scheduled),
    sessions: Object.entries(schedule.sessions).map(([key, entry]) => ({
      key,
      name: entry.name,
      where: entry.where,
      movement_count: entry.movements.length,
    })),
    up_next: upNext(schedule, logged, nextSessionAt),
    last_logged: last ? { session: last.session_key, day: last.day } : null,
    movements: today.movements.map((planned) => {
      const key = planned.name.trim();
      if (!cards.has(key)) {
        cards.set(key, findMovement(database, person.id, planned.name));
        history.set(key, findLastSets(database, person.id, key, day));
      }
      return {
        ...planned,
        card: cards.get(key) ?? null,
        last: history.get(key) ?? null,
      };
    }),
  };
}
