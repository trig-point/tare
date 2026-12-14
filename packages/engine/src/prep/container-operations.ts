import { createHash } from "node:crypto";
import { z as zod } from "zod";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  type OperationResult,
  operationPerson,
} from "../operations/registry.ts";
import { insertPrepContainerAction } from "../queries/prep/insert-prep-container-action.ts";
import { selectPrepContainerAction } from "../queries/prep/select-prep-container-action.ts";
import {
  discardContainer,
  freezeContainer,
  moveContainer,
  ownedContainer,
} from "./containers.ts";

const identifier = zod.number().int().positive();
const containerInput = {
  mutation_id: zod.uuid(),
  container_id: identifier,
  revision: identifier,
};
const containerResult = zod.strictObject({
  container_id: identifier,
  state: zod.enum(["planned_prep", "fridge", "frozen", "eaten", "discarded"]),
  revision: identifier,
  planned_item_id: identifier.nullable(),
});

type Action = "move" | "freeze" | "discard";
type ContainerRequest = zod.output<zod.ZodObject<typeof containerInput>>;

/** The revision and mutation id are left out so a retry after a reread replays. */
function requestHash(
  action: Action,
  containerId: number,
  target: { day: string; position: number } | null,
) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        operation: action,
        container_id: containerId,
        day: target?.day ?? null,
        position: target?.position ?? null,
      }),
    )
    .digest("hex");
}

/** Replay, owner lookup and revision guard come before the core's own state checks. */
function runContainerAction(
  context: OperationContext,
  input: ContainerRequest,
  action: Action,
  target: { day: string; position: number } | null,
  perform: (scope: WriteScope, now: Date) => void,
): OperationResult {
  const person = operationPerson(context);
  const now = context.clock.now();
  const hash = requestHash(action, input.container_id, target);
  const mutationId = input.mutation_id.toLowerCase();
  return writeTransaction(context.database, (scope) => {
    const database = scopeDatabase(scope);
    const prior = selectPrepContainerAction(database, {
      user_id: person.id,
      mutation_id: mutationId,
    });
    if (prior) {
      if (prior.request_hash !== hash)
        throw new OperationError(409, "mutation_conflict");
      return {
        status: 200,
        body: containerResult.parse(JSON.parse(prior.result)),
      };
    }
    const container = ownedContainer(scope, person.id, input.container_id);
    if (container.revision !== input.revision)
      throw new OperationError(409, "stale_revision");
    perform(scope, now);
    const after = ownedContainer(scope, person.id, input.container_id);
    const result = containerResult.parse({
      container_id: after.id,
      state: after.state,
      revision: after.revision,
      planned_item_id: after.planned_item_id,
    });
    insertPrepContainerAction(database, {
      user_id: person.id,
      mutation_id: mutationId,
      action,
      container_id: input.container_id,
      request_hash: hash,
      result: JSON.stringify(result),
      created_at: now.toISOString(),
    });
    return { status: 200, body: result };
  });
}

const freezeInput = zod.strictObject(containerInput);

export const freezeContainerOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  name: "freeze_container",
  method: "POST",
  path: "/api/prep/containers/freeze",
  bodyLimit: 1024,
  description:
    "Freeze a prepped container that is in the fridge. Send a UUID mutation_id, the container_id and its current revision. The container becomes frozen with no spoil-by day, and any planned item it filled is skipped. Returns the container's new state and revision. The week revision does not change. Retrying the same mutation_id with the same request returns the stored result. Errors: 404 container_not_found (also for another person's container); 409 stale_revision, mutation_conflict, container_not_in_fridge.",
  input: freezeInput,
  output: containerResult,
  handler: (input, context) =>
    runContainerAction(context, input, "freeze", null, (scope, now) =>
      freezeContainer(
        scope,
        operationPerson(context).id,
        input.container_id,
        now.toISOString(),
      ),
    ),
});

const discardInput = zod.strictObject(containerInput);

export const discardContainerOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  name: "discard_container",
  method: "POST",
  path: "/api/prep/containers/discard",
  bodyLimit: 1024,
  description:
    "Discard a container that is planned, in the fridge or frozen. Send a UUID mutation_id, the container_id and its current revision. The container becomes discarded and any planned item it filled is skipped. Returns the container's new state and revision. The week revision does not change. Retrying the same mutation_id with the same request returns the stored result. Errors: 404 container_not_found (also for another person's container); 409 stale_revision, mutation_conflict, container_not_discardable (eaten or already discarded).",
  input: discardInput,
  output: containerResult,
  handler: (input, context) =>
    runContainerAction(context, input, "discard", null, (scope, now) =>
      discardContainer(
        scope,
        operationPerson(context).id,
        input.container_id,
        now.toISOString(),
      ),
    ),
});

const moveInput = zod.strictObject({
  ...containerInput,
  day: zod.iso.date(),
  position: zod.number().int().nonnegative(),
});

export const moveContainerOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  name: "move_container",
  method: "POST",
  path: "/api/prep/containers/move",
  bodyLimit: 1024,
  description:
    "Move a planned or fridge container to a later slot. Send a UUID mutation_id, the container_id and its current revision, and the target day and position (the slot, from read_plan). Later means the slot has not ended and sorts after the container's current placement by day and slot start; it may be a different slot name. A container with no live placement can go to any slot not yet ended, today or later. The food is placed with 1 serving, replacing an open ordinary or meal-kit item there (the meal stays on hand), and the slot it left is skipped. Returns the container's new state, revision and planned_item_id. The week revision does not change. Retrying the same mutation_id with the same request returns the stored result. Errors: 404 container_not_found (also for another person's container); 400 slot_not_found; 409 stale_revision, mutation_conflict, container_not_movable (frozen, eaten or discarded), day_in_past, day_outside_open_weeks, no_day_type, container_already_in_slot, slot_ended, slot_not_later, before_prep_day, container_spoils, slot_holds_container, slot_has_intake.",
  input: moveInput,
  output: containerResult,
  handler: (input, context) =>
    runContainerAction(
      context,
      input,
      "move",
      { day: input.day, position: input.position },
      (scope, now) =>
        moveContainer(scope, operationPerson(context), now, {
          containerId: input.container_id,
          day: input.day,
          position: input.position,
        }),
    ),
});

export const containerOperations = [
  moveContainerOperation,
  freezeContainerOperation,
  discardContainerOperation,
];
