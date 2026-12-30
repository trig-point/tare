import { z as zod } from "zod";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import { shiftDay } from "../logging/day.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
  operationStock,
} from "../operations/registry.ts";
import type { BatchInputOutcome } from "../pantry/requests.ts";
import { currentPlanSettings, personToday, weekEnd } from "../plan/weeks.ts";
import { insertPrepBatchPrep } from "../queries/prep/insert-prep-batch-prep.ts";
import { listBatchContainers } from "../queries/prep/list-batch-containers.ts";
import { listPrepBatchInputs } from "../queries/prep/list-prep-batch-inputs.ts";
import { selectActivePurchase } from "../queries/prep/select-active-purchase.ts";
import { selectPrepBatchPrep } from "../queries/prep/select-prep-batch-prep.ts";
import { selectPrepBatchPrepByMutation } from "../queries/prep/select-prep-batch-prep-by-mutation.ts";
import { selectPrepBatchWeek } from "../queries/prep/select-prep-batch-week.ts";
import { selectPlannedItem } from "../queries/select-planned-item.ts";
import { fridgeContainer } from "./containers.ts";

const identifier = zod.number().int().positive();
const releasedPair = zod.strictObject({
  container_id: identifier,
  planned_item_id: identifier,
});
const requestState = zod.enum([
  "pending",
  "sending",
  "uncertain",
  "rejected",
  "delivered",
  "cancelled",
  "abandoned",
]);
const stockReason = zod.enum([
  "disabled",
  "not_owner",
  "reset_required",
  "no_binding",
  "product_missing",
  "unit_mismatch",
  "tare_enabled",
]);
const markPreppedOutput = zod.strictObject({
  batch_id: identifier,
  prep_day: zod.iso.date(),
  spoil_by: zod.iso.date(),
  containers: zod.array(
    zod.strictObject({
      container_id: identifier,
      number: identifier,
      state: zod.enum([
        "planned_prep",
        "fridge",
        "frozen",
        "eaten",
        "discarded",
      ]),
      revision: identifier,
      spoil_by: zod.iso.date().nullable(),
      planned_item_id: identifier.nullable(),
    }),
  ),
  released: zod.array(releasedPair),
  consumed: zod.array(
    zod.strictObject({
      position: zod.number().int().nonnegative(),
      food_name: zod.string(),
      request_id: zod.string(),
      state: requestState,
    }),
  ),
  not_consumed: zod.array(
    zod.strictObject({
      position: zod.number().int().nonnegative(),
      food_name: zod.string(),
      reason: stockReason,
    }),
  ),
  created: zod.boolean(),
});

type Receipt = { batch_id: number; prep_day: string; spoil_by: string };

/** The receipt's stored day and pairs, the containers as they stand and the outcomes' current request states. */
function preppedView(
  scope: WriteScope,
  userId: number,
  receipt: Receipt & { released: string },
  outcomes: BatchInputOutcome[],
  created: boolean,
) {
  const database = scopeDatabase(scope);
  const names = new Map(
    listPrepBatchInputs(database, {
      user_id: userId,
      batch_id: receipt.batch_id,
    }).map((input) => [input.position, input.food_name]),
  );
  const nameOf = (position: number) => {
    const name = names.get(position);
    if (name === undefined) throw new Error("Outcome has no batch input");
    return name;
  };
  return markPreppedOutput.parse({
    batch_id: receipt.batch_id,
    prep_day: receipt.prep_day,
    spoil_by: receipt.spoil_by,
    containers: listBatchContainers(database, {
      user_id: userId,
      batch_id: receipt.batch_id,
    }).map((container) => ({
      container_id: container.id,
      number: container.number,
      state: container.state,
      revision: container.revision,
      spoil_by: container.spoil_by,
      planned_item_id: container.planned_item_id,
    })),
    released: zod.array(releasedPair).parse(JSON.parse(receipt.released)),
    consumed: outcomes.flatMap((outcome) =>
      outcome.request_id === null || outcome.state === null
        ? []
        : [
            {
              position: outcome.position,
              food_name: nameOf(outcome.position),
              request_id: outcome.request_id,
              state: outcome.state,
            },
          ],
    ),
    not_consumed: outcomes.flatMap((outcome) =>
      outcome.reason === null
        ? []
        : [
            {
              position: outcome.position,
              food_name: nameOf(outcome.position),
              reason: outcome.reason,
            },
          ],
    ),
    created,
  });
}

export const markBatchPreppedOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  name: "mark_batch_prepped",
  method: "POST",
  path: "/api/plan/batch/prepped",
  bodyLimit: 1024,
  description:
    "Mark a batch prepped today only after the person said they cooked it. The batch must have an active grocery purchase. Send a UUID mutation_id and the batch_id. Every planned_prep container moves to the fridge with a spoil-by day of today plus the keep setting, and a container placed on a day before today or after its spoil-by day is released for the sweep: its item is skipped and its link cleared. Every stored input is queued for the pantry in full, whatever the container count; inputs that could not be queued are listed in not_consumed with a reason, and the batch is still prepped. Early prep is allowed. The week revision does not change. Returns 201 the first time and 200 on a retry of the same mutation_id, which returns the stored prep day, spoil-by day and released pairs, the containers as they stand now, and the inputs' current request states. Errors: 404 batch_not_found (also for another person's batch); 409 mutation_conflict, batch_already_prepped, week_closed, no_containers_to_prep, batch_not_bought; 400 invalid_request when a stored amount cannot be queued.",
  input: zod.strictObject({ mutation_id: zod.uuid(), batch_id: identifier }),
  output: markPreppedOutput,
  handler(input, context) {
    const person = operationPerson(context);
    const stock = operationStock(context);
    const now = context.clock.now();
    const mutationId = input.mutation_id.toLowerCase();
    return writeTransaction(context.database, (scope) => {
      const database = scopeDatabase(scope);
      const [prior] = selectPrepBatchPrepByMutation(database, {
        user_id: person.id,
        mutation_id: mutationId,
      });
      if (prior) {
        if (prior.batch_id !== input.batch_id)
          throw new OperationError(409, "mutation_conflict");
        const outcomes = stock.recordBatch(
          scope,
          person.id,
          { id: prior.batch_id },
          [],
          false,
        );
        return {
          status: 200,
          body: preppedView(scope, person.id, prior, outcomes, false),
        };
      }

      const [batch] = selectPrepBatchWeek(database, {
        user_id: person.id,
        id: input.batch_id,
      });
      if (!batch) throw new OperationError(404, "batch_not_found");
      if (
        selectPrepBatchPrep(database, {
          user_id: person.id,
          batch_id: batch.id,
        }).length > 0
      )
        throw new OperationError(409, "batch_already_prepped");
      const prepDay = personToday(person, now);
      if (weekEnd(batch.week_start) < prepDay)
        throw new OperationError(409, "week_closed");
      const planned = listBatchContainers(database, {
        user_id: person.id,
        batch_id: batch.id,
      }).filter((container) => container.state === "planned_prep");
      if (planned.length === 0)
        throw new OperationError(409, "no_containers_to_prep");
      if (
        selectActivePurchase(database, {
          user_id: person.id,
          batch_id: batch.id,
        }).length === 0
      )
        throw new OperationError(409, "batch_not_bought");

      const spoilBy = shiftDay(
        prepDay,
        currentPlanSettings(database, person.id, prepDay).keep_days,
      );
      // Every release is decided before the first write.
      const moves = planned.map((container) => {
        const item =
          container.planned_item_id === null
            ? null
            : selectPlannedItem(database, {
                user_id: person.id,
                id: container.planned_item_id,
              });
        return {
          container,
          release: item !== null && (item.day < prepDay || item.day > spoilBy),
        };
      });
      for (const { container, release } of moves)
        fridgeContainer(
          scope,
          person.id,
          container,
          spoilBy,
          release,
          now.toISOString(),
        );
      const receipt = {
        batch_id: batch.id,
        prep_day: prepDay,
        spoil_by: spoilBy,
        released: JSON.stringify(
          moves.flatMap(({ container, release }) =>
            release
              ? [
                  {
                    container_id: container.id,
                    planned_item_id: container.planned_item_id,
                  },
                ]
              : [],
          ),
        ),
      };
      insertPrepBatchPrep(database, {
        user_id: person.id,
        mutation_id: mutationId,
        created_at: now.toISOString(),
        ...receipt,
      });
      const outcomes = stock.recordBatch(
        scope,
        person.id,
        { id: batch.id },
        listPrepBatchInputs(database, {
          user_id: person.id,
          batch_id: batch.id,
        }),
        true,
      );
      return {
        status: 201,
        body: preppedView(scope, person.id, receipt, outcomes, true),
      };
    });
  },
});
