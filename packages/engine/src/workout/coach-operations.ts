import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { selectActivity } from "../queries/select-activity.ts";
import { selectActivitySets } from "../queries/select-activity-sets.ts";
import { updateActivityProposal } from "../queries/update-activity-proposal.ts";
import { selectWorkoutSchedule } from "../queries/workout/select-workout-schedule.ts";
import { loggedSources, setView } from "../signals/merged-workouts.ts";
import {
  isDeload,
  type Proposal,
  patchLoads,
  proposal,
  proposeLoads,
} from "./coach.ts";
import { readSchedule, saveSchedule } from "./operations.ts";
import { scheduleDocument } from "./schedule.ts";

const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser",
  admin: false,
  bodyLimit: 1024,
} as const;
const output = zod.strictObject({ proposal: proposal.nullable() });
const sessionId = zod.number().int().positive();

function ownedSession(database: Database, userId: number, id: number) {
  const session = selectActivity(database, { user_id: userId, id });
  if (!session || !loggedSources.has(session.source))
    throw new OperationError(404, "not_found");
  return session;
}

const storedProposal = (raw: string | null): Proposal | null =>
  raw === null ? null : proposal.parse(JSON.parse(raw));

export const coachOperations = [
  defineOperation({
    ...shared,
    name: "propose_workout_changes",
    method: "POST",
    path: "/api/activities/coach/propose",
    input: zod.strictObject({ id: sessionId }),
    output,
    handler(input, context) {
      const { database } = context;
      const userId = operationPerson(context).id;
      const result = writeTransaction(database, () => {
        const session = ownedSession(database, userId, input.id);
        const stored = storedProposal(session.coach_proposal);
        if (stored && stored.status !== "pending") return stored;
        const schedule = readSchedule(database, userId);
        const planned =
          schedule && session.session_key
            ? schedule.sessions[session.session_key]
            : undefined;
        const lines =
          schedule && session.session_key && planned
            ? proposeLoads(
                planned.movements,
                selectActivitySets(database, {
                  user_id: userId,
                  from: session.day,
                  to: session.day,
                })
                  .filter((row) => row.session_id === session.id)
                  .map(setView),
                isDeload(schedule, session.session_key, session.day),
              )
            : [];
        const next: Proposal | null = lines.length
          ? { status: "pending", lines }
          : null;
        const json = next === null ? null : JSON.stringify(next);
        if (json !== session.coach_proposal)
          updateActivityProposal(
            database,
            { coach_proposal: json },
            { user_id: userId, id: session.id },
          );
        return next;
      });
      return { status: 200, body: { proposal: result } };
    },
  }),
  defineOperation({
    ...shared,
    name: "decide_workout_changes",
    method: "POST",
    path: "/api/activities/coach/decision",
    input: zod.strictObject({
      id: sessionId,
      decision: zod.enum(["approve", "dismiss"]),
    }),
    output,
    handler(input, context) {
      const { database } = context;
      const userId = operationPerson(context).id;
      const result = writeTransaction(database, () => {
        const session = ownedSession(database, userId, input.id);
        const stored = storedProposal(session.coach_proposal);
        if (!stored) throw new OperationError(404, "not_found");
        if (stored.status !== "pending") return stored;
        const changes = stored.lines.filter((line) => line.action !== "hold");
        if (input.decision === "approve" && changes.length) {
          const row = selectWorkoutSchedule(database, { user_id: userId });
          const schedule = row
            ? scheduleDocument.parse(JSON.parse(row.document))
            : null;
          const patched =
            schedule && session.session_key
              ? patchLoads(schedule, session.session_key, changes)
              : null;
          if (!row || !patched || !scheduleDocument.safeParse(patched).success)
            throw new OperationError(409, "proposal_stale");
          saveSchedule(context, userId, patched, row.updated_at);
        }
        const next: Proposal = {
          ...stored,
          status: input.decision === "approve" ? "approved" : "dismissed",
        };
        updateActivityProposal(
          database,
          { coach_proposal: JSON.stringify(next) },
          { user_id: userId, id: session.id },
        );
        return next;
      });
      return { status: 200, body: { proposal: result } };
    },
  }),
];
